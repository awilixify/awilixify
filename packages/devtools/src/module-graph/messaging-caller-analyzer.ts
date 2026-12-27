import { statSync } from "node:fs";
import {
	getConnectionMetadata,
	hasUseClass,
	type InternalModuleLike,
	type TransportClient,
} from "awilixify/devtools";
import {
	type ClassDeclaration,
	type Expression,
	Node,
	type ObjectLiteralExpression,
	type Project,
	type SourceFile,
	SyntaxKind,
} from "ts-morph";
import type { Deps } from "../devtools.module.js";
import type { ModuleGraphNode } from "../dtos/index.js";

const CALL_PATTERNS = new Map([
	["emit", "events"],
	["emitWithResult", "events"],
	["publish", "messages"],
	["fetch", "requests"],
]);

export class MessagingCallerAnalyzer {
	private fingerprint = "";
	private readonly fileStamps = new Map<string, string>();
	private modules: ModuleGraphNode[] = [];

	constructor(
		private readonly graphCollector: Deps["graphCollector"],
		private readonly decoratorScanner: Deps["decoratorScanner"],
	) {}

	analyze(): void {
		const graph = this.graphCollector.getModuleGraph();
		const project = this.decoratorScanner.getProject();

		if (!project) return;

		const sources = project
			.getSourceFiles()
			.filter(
				(source) =>
					!source.isDeclarationFile() &&
					!source.getFilePath().includes("/node_modules/"),
			);
		const fingerprint = sources
			.map((source) => this.refreshSource(source))
			.join("|");

		if (
			fingerprint === this.fingerprint &&
			graph.modules.length === this.modules.length &&
			graph.modules.every((module, index) => module === this.modules[index])
		)
			return;

		const moduleObjects = this.collectModuleObjects(project);

		for (const module of graph.modules) {
			module.callers = [];
			const runtimeModule = this.graphCollector.getModule(module.id);
			const objects = moduleObjects.get(module.name) ?? [];
			const object = objects[0];

			if (!runtimeModule || objects.length !== 1 || !object) continue;

			const classes = this.getClassTargets(object, runtimeModule);

			for (const target of classes) {
				const className = target.getName();

				if (
					!className ||
					classes.some(
						(other) => other !== target && other.getName() === className,
					)
				)
					continue;

				for (const consumerId of this.collectConsumers(module.id, target))
					module.callers.push({ className, consumerId });
			}
		}

		this.fingerprint = fingerprint;
		this.modules = graph.modules;
	}

	private refreshSource(source: SourceFile): string {
		const file = source.getFilePath();
		try {
			const stat = statSync(file);
			const stamp = `${stat.mtimeMs}:${stat.size}`;
			if (this.fileStamps.get(file) !== stamp) {
				source.refreshFromFileSystemSync();
				this.fileStamps.set(file, stamp);
			}
			return `${file}:${stamp}`;
		} catch {
			source.forget();
			return `${file}:unavailable`;
		}
	}

	private collectModuleObjects(
		project: Project,
	): Map<string, ObjectLiteralExpression[]> {
		const result = new Map<string, ObjectLiteralExpression[]>();

		for (const source of project.getSourceFiles()) {
			if (
				source.isDeclarationFile() ||
				source.getFilePath().includes("/node_modules/")
			)
				continue;

			for (const call of source.getDescendantsOfKind(
				SyntaxKind.CallExpression,
			)) {
				const object = call.getArguments()[0];

				if (!Node.isObjectLiteralExpression(object)) continue;

				const name = this.propertyValue(object, "name");

				if (!Node.isStringLiteral(name)) continue;

				const key = name.getLiteralValue();
				result.set(key, [...(result.get(key) ?? []), object]);
			}
		}
		return result;
	}

	private getClassTargets(
		object: ObjectLiteralExpression,
		module: InternalModuleLike,
	): ClassDeclaration[] {
		const targets: ClassDeclaration[] = [];
		const providers = this.propertyValue(object, "providers");

		if (Node.isObjectLiteralExpression(providers)) {
			for (const property of providers.getProperties()) {
				if (
					!Node.isPropertyAssignment(property) &&
					!Node.isShorthandPropertyAssignment(property)
				)
					continue;

				const registrationKey = property.getName().replace(/^["']|["']$/g, "");
				const runtime = module.providers?.[registrationKey];
				const implementation = hasUseClass(runtime)
					? runtime.useClass
					: runtime;

				if (typeof implementation !== "function") continue;

				let value = Node.isPropertyAssignment(property)
					? property.getInitializer()
					: property.getNameNode();

				if (Node.isObjectLiteralExpression(value))
					value = this.propertyValue(value, "useClass");

				const declaration = value ? this.resolveClass(value) : undefined;

				if (declaration && declaration.getName() === implementation.name)
					targets.push(declaration);
			}
		}

		for (const key of [
			"controllers",
			"queryHandlers",
			"commandHandlers",
		] as const) {
			const values = this.propertyValue(object, key);

			if (!Node.isArrayLiteralExpression(values)) continue;

			for (const [index, element] of values.getElements().entries()) {
				const runtime = module[key]?.[index];
				const implementation = hasUseClass(runtime)
					? runtime.useClass
					: runtime;
				const value = Node.isObjectLiteralExpression(element)
					? this.propertyValue(element, "useClass")
					: element;
				const declaration = value ? this.resolveClass(value) : undefined;

				if (
					declaration &&
					typeof implementation === "function" &&
					declaration.getName() === implementation.name
				) {
					targets.push(declaration);
				}
			}
		}
		return [...new Set(targets)];
	}

	private propertyValue(
		object: ObjectLiteralExpression,
		name: string,
	): Expression | undefined {
		const property = object.getProperty(name);

		return Node.isPropertyAssignment(property)
			? property.getInitializer()
			: undefined;
	}

	private resolveClass(expression: Expression): ClassDeclaration | undefined {
		const symbol = expression.getSymbol();
		return (
			(symbol?.getAliasedSymbol() ?? symbol)
				?.getDeclarations()
				.find(Node.isClassDeclaration) ??
			expression
				.getType()
				.getConstructSignatures()[0]
				?.getReturnType()
				.getSymbol()
				?.getDeclarations()
				.find(Node.isClassDeclaration)
		);
	}

	private collectConsumers(
		moduleId: string,
		target: ClassDeclaration,
	): Set<string> {
		const consumerIds = new Set<string>();

		for (const method of target.getInstanceMethods()) {
			for (const call of method.getDescendantsOfKind(
				SyntaxKind.CallExpression,
			)) {
				if (
					call.getFirstAncestorByKind(SyntaxKind.MethodDeclaration) !== method
				)
					continue;

				const access = call.getExpression();

				if (!Node.isPropertyAccessExpression(access)) continue;
				const contractsProperty = CALL_PATTERNS.get(access.getName());
				if (!contractsProperty) continue;

				const receiver = access.getExpression();
				try {
					const id = this.resolveConsumerId(
						moduleId,
						receiver,
						call.getArguments()[0],
						contractsProperty,
					);
					if (id) consumerIds.add(id);
				} catch {
					// Incomplete source or unresolved DI must not produce speculative connections.
				}
			}
		}
		return consumerIds;
	}

	private resolveConsumerId(
		moduleId: string,
		receiver: Expression,
		argument: Node | undefined,
		contractsProperty: string,
	): string | undefined {
		if (
			!Node.isPropertyAccessExpression(receiver) ||
			receiver.getExpression().getKind() !== SyntaxKind.ThisKeyword ||
			!receiver
				.getSymbol()
				?.getDeclarations()
				.some(Node.isParameterDeclaration) ||
			!Node.isNewExpression(argument)
		)
			return undefined;

		const contractConstructor = argument.getExpression();
		if (!Node.isPropertyAccessExpression(contractConstructor)) return undefined;
		const contracts = contractConstructor.getExpression();
		if (
			!Node.isPropertyAccessExpression(contracts) ||
			contracts.getName() !== contractsProperty
		)
			return undefined;
		const contractReceiver = contracts.getExpression();
		if (
			!Node.isPropertyAccessExpression(contractReceiver) ||
			contractReceiver.getExpression().getKind() !== SyntaxKind.ThisKeyword ||
			contractReceiver.getName() !== receiver.getName()
		)
			return undefined;

		const client = this.graphCollector
			.getModuleScope(moduleId)
			?.resolve<
				Partial<TransportClient> &
					Record<string, Readonly<Record<string, object>> | undefined>
			>(receiver.getName());
		const contractsByName = client?.[contractsProperty];
		const connection = client && getConnectionMetadata(client);
		if (
			typeof connection?.getConsumerId !== "function" ||
			(contractsProperty === "requests" && connection.transport !== "http") ||
			!contractsByName ||
			!Object.hasOwn(contractsByName, contractConstructor.getName())
		)
			return undefined;
		const contract = contractsByName[contractConstructor.getName()];
		return contract ? connection.getConsumerId(contract) : undefined;
	}
}
