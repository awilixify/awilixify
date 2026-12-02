# @awilixify/cache-manager

Cache-manager integration for Awilixify. Exports a singleton `cacheManager` provider and a `@Cache` method decorator backed by native `wrap()`.

## Installation

```sh
npm install @awilixify/cache-manager awilixify
```

## Usage

```ts
import { Cache, CacheModule } from "@awilixify/cache-manager";
import { createModule, DIContext, type ModuleDef } from "awilixify";

const cacheModule = CacheModule({ ttl: 60_000 });

type AppDef = ModuleDef<{
  imports: [typeof cacheModule];
  providers: { users: UsersService };
}>;

class UsersService {
  constructor(private readonly cacheManager: AppDef["deps"]["cacheManager"]) {}

  @Cache({
    key: (id: string) => `users:${id}`,
    ttl: 30_000,
  })
  async findById(id: string) {
    // Load from your database here.
    return { id };
  }

  async invalidate(id: string) {
    await this.cacheManager.del(`users:${id}`);
  }
}

const app = DIContext.create(
  createModule<AppDef>({
    name: "App",
    imports: [cacheModule],
    providers: { users: UsersService },
  }),
);

await app.init();
const users = app.scope.resolve<UsersService>("users");
await users.findById("123");
await app.close();
```

Import the same cache module instance into each module that needs its provider or decorator interceptor.

## Stores

Pass native cache-manager options to `CacheModule`. The decorator does not depend on the selected stores.

For cache-manager 7's Keyv 5 API, install compatible adapters:

```sh
npm install keyv@^5 @keyv/redis@^5
```

```ts
import KeyvRedis from "@keyv/redis";
import { Keyv } from "keyv";
import { CacheModule } from "@awilixify/cache-manager";

const cacheModule = CacheModule({
  stores: [new Keyv(new KeyvRedis("redis://localhost:6379"))],
  ttl: 60_000,
});
```

For memory plus Redis, use `stores: [new Keyv(), new Keyv(new KeyvRedis(url))]`. Store ordering, refresh options, error behavior, and non-blocking mode follow cache-manager. Multiple stores do not automatically coordinate local invalidation across application instances.

## Cleanup

The module creates its cache manager internally. An eager singleton registered during `app.init()` disconnects it in `onShutdown` by default, after all `beforeShutdown` hooks finish and before DI disposal.
