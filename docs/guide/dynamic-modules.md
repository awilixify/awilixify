# Configurable Modules

Configurable modules accept runtime configuration via a wrapper function.
Each call returns a separate static module instance.

That means the returned module is different for every importer.
In practice, this is similar to a `forFeature(...)` style API:
every import gets a fresh module instance with its own providers and configuration.

```typescript
import { createModule, type ModuleDef } from "awilixify";

type DatabaseModuleDef = ModuleDef<{
  providers: {
    connectionString: string;
    databaseService: DatabaseService;
  };
  exports: ["databaseService"];
}>;

export function DatabaseModule(config: { connectionString: string }) {
  return createModule<DatabaseModuleDef>(
    {
      name: "DatabaseModule",
      providers: {
        connectionString: config.connectionString,
        databaseService: DatabaseService,
      },
      exports: ["databaseService"],
    },
    {
      hashNameFrom: config,
    },
  );
}

export const UserModule = createModule<UserModuleDef>({
  name: "UserModule",
  imports: [
    DatabaseModule({
      connectionString: "postgresql://localhost:5432/myapp",
    }),
  ],
});
```

Because each wrapper call creates a new module instance, controller registration also happens per instance by default.
That is why `registerControllers` exists.

If you import the same dynamic module shape multiple times but only want one instance to register controllers, use `registerControllers: false` on the others.
Otherwise, if the same controller class is registered more than once, awilixify throws a duplication error.

```typescript
export function AuthModule(config: { jwtSecret: string; audience: string }) {
  return createModule<AuthModuleDef>(
    {
      name: "AuthModule",
      controllers: [AuthController],
      providers: {
        jwtSecret: config.jwtSecret,
        audience: config.audience,
      },
    },
    {
      hashNameFrom: config,
      registerControllers: config.audience === "users",
    },
  );
}

export const AppModule = createModule<AppModuleDef>({
  name: "AppModule",
  imports: [
    AuthModule({ jwtSecret: "user-secret", audience: "users" }),
    AuthModule({ jwtSecret: "admin-secret", audience: "admins" }),
  ],
});
```

## Inject configuration

`configureModule` runs a module factory during `DIContext.create()` or
`AsyncDIContext.create()`, injecting local providers and exports from its configuration imports:

```typescript
const MessagingDocsModule = configureModule({
  imports: [ConfigModule],
  inject: ["configService"],
  useFactory: (config) => RabbitMqAsyncApiDocsModule({
    title: "Orders Messaging API",
    version: config.get("imageVersion"),
    server: {
      host: `${config.get("rabbitMqHost")}:${config.get("rabbitMqPort")}`,
    },
  }),
});

const context = DIContext.create({ name: "App", imports: [MessagingDocsModule] });
await context.init();
```

Import `configureModule` from `awilixify`. Injection arguments are inferred from
local provider keys and imported exports. Typed modules returned by the factory retain their
export types for consumers. Factories may return a module or `Promise<Module>`.
Async factories require `AsyncDIContext`; `DIContext` rejects promise results.

Configuration dependencies are resolved before the factory runs. Their
constructors have run, but lifecycle hooks have not. Put synchronous environment
loading and validation in the configuration provider's constructor. A provider
may still use `onInit` for separate startup work; the factory cannot rely on its
results. Keep `eager: true` if the provider should also be resolved during
`init()` when nothing requests it earlier.

Scopes are available after context creation. Returned modules use normal
registration, validation, overrides, and lifecycle handling, including eager
providers. Each descriptor runs once per context, even when shared by importers.
Configuration cycles are rejected.

Configured modules must be imports or global modules, not the root module.
Keep the root as a plain module that aggregates configured imports.

Ordinary globals are registered first. Configured globals are then resolved and
registered in the order they appear in `globalModules`, so a configuration
factory can inject exports from an earlier configured global.

`AsyncDIContext` awaits async local and imported providers before running
the factory, then awaits its result. Await `AsyncDIContext.create()` to obtain the
context. Lifecycle hooks run during `context.init()`, not configuration.

### Callable module factories

If `useFactory` returns a callable module factory, scope it as usual:

```typescript
const ConfigModule = configureModule({
  imports: [SecretsModule],
  inject: ["secrets"],
  useFactory: (secrets) => createConfigModuleFactory({
    validate: (env) => validateConfig({ ...env, ...secrets }),
  }),
});

const AuthConfig = ConfigModule({ keys: ["auth"] });
const context = await AsyncDIContext.create({
  name: "App",
  imports: [AuthConfig],
});
```

Calls are deferred until context creation. The original factory resolves once per
context; each scoped descriptor is invoked once and cached. Import `ConfigModule`
itself for root access. Static configured modules remain non-callable in TypeScript.

Generic inference preserves config-key and Kysely table restrictions. Configuration
may be async; scope factories must return modules synchronously.

Use scoped descriptors only as imports. Their types describe resolved modules, but
fields such as `providers` are absent at runtime. Don't inspect, spread, or modify
them; extend concrete modules inside `useFactory` instead. Custom factory properties
are not forwarded either.

### Local configuration providers

Use `providers` to avoid creating a separate module just for configuration.
`imports` can be omitted when no imported dependencies are needed:

```typescript
const messaging = configureModule({
  providers: { config: ConfigService },
  inject: ["config"],
  useFactory: (config) => MessagingModule({ host: config.getHost() }),
});
```

Local factory providers can inject imported exports and other local providers:

```typescript
const messaging = configureModule({
  imports: [SecretsModule],
  providers: {
    config: {
      inject: ["secrets"],
      useFactory: (secrets: SecretsService) => ({
        host: secrets.get("BROKER_HOST"),
      }),
    },
  },
  inject: ["config"],
  useFactory: (config) => MessagingModule({ host: config.host }),
});
```

As with ordinary module providers, use `createFactoryProvider<Dependencies>()`
or explicit parameter annotations to type a local provider factory's arguments.
Arguments to the outer module factory are inferred from the local provider values
and imported exports.

Local providers are private to the configuration scope. They are not merged into
the returned module or exported to its consumers. Their scopes remain alive until
the context closes and use normal lifecycle and disposal handling. Async local
providers require `AsyncDIContext`.
