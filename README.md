# Folly

Sometimes you need something that only _looks_ like a fortress.[^1]

Folly is a mock API, generated from standard API specifications (currently OpenAPI-only). Folly answers from the OpenAPI specs. You can change how it answers with YAML configuration files.

## Terms

| Term | Meaning |
|---|---|
| **Scenario** | The file or files that describe the mocks that a client uses in one test. A scenario file names resources, and their lifecycles, and the requests that return them. |
| **Behavior** | A setting that shapes how Folly answers some requests: a resource lifecycle, a token operation, a seed, a list rule, or a fault of a slot. Behaviors are the direct way to configure Folly. |
| **Flow** | The old way to describe a scenario: an Arazzo workflow that Folly replays in order. Arazzo is a client specification and Folly is a server, so flows are deprecated and Folly can remove them. |
| **Instance** | One use of a scenario. Each create request that starts a scenario makes an instance. Many instances can be active at the same time. |
| **Slot** | A name that you choose, in a scenario file, for one resource of an instance. A create request fills a slot. |

A request that no setting covers goes the normal way: Prism, the resource store, and the spec examples. Settings shape some requests. They do not restrict the others.

Folly mocks the Equinix APIs. Its goal is integration tests for API clients, for example the [Equinix Terraform provider](https://github.com/equinix/terraform-provider-equinix).

> **Status:** Folly serves the specs with a resource store, resource state machines, tokens, fixed responses, scenario files with faults, and (optionally) flows. The state machine settings are a prototype and can change. See [DEVELOPMENT.md](DEVELOPMENT.md) for the plan.

## Scope

| In scope | Not in scope (later) |
|---|---|
| Specs from the Equinix API catalog | Warn-only mode for validation mismatches |
| A per-run resource store that keeps responses consistent | A 418 response for mismatches |
| Resource state machines, seeds, and list rules, set in the configuration file | Filtering and sorting of list and search responses |
| Tokens and fixed responses, set in the configuration file. Faults, set in a scenario file | STS token exchange |
| Scenario files, with instances, slots, and references between resources of one instance | Specs other than OpenAPI 3.x (Swagger 2, AsyncAPI) |
| Prism request and response validation, Prism failure behavior | |

Folly does not invent new failure modes. When a request or response does not match the spec, Folly uses the behavior and the error templates of Prism. See "Validation behavior".

## How Folly answers a request

Folly with no configuration file answers every request from the spec examples, and keeps the resources that clients create (see "Resources and the store"). The configuration file adds behavior. Folly applies the settings in this order, and the first one that answers a request wins:

1. **Token check.** With `requireToken: true`, a request without a token that Folly issued gets the 401 of the spec.
2. **Fixed responses (deprecated).** A fixed operation answers with its fixed response.
3. **Faults.** A fault of a scenario slot that applies to the request makes it fail (see "Scenario files").
4. **Flows.** A flow that owns the operation answers the request. A request that no flow accepts goes on to step 5.
5. **List rules.** A list rule of a scenario instance (see "Scenario files"), or else a list rule of a `resources` entry, answers with the resources that it selects (see "Seeds and list rules").
6. **Prism and the resource store.** Prism validates the request and gives the example response. The store makes the response consistent with the resources that clients created. A resource state machine and the computed values apply here. A token operation gets a new token here.

The top-level keys of the configuration file:

| Key | Content | Section |
|---|---|---|
| `specs` | The spec directory, relative to the configuration file. | "Commands" |
| `stateful` | `false` turns the resource store off. | "Resources and the store" |
| `resources` | State machines, computed values, seeds, and list rules for the resources of a collection. | "Resource state machines", "Seeds and list rules" |
| `tokens`, `requireToken` | The operations that issue tokens, and the check for them. | "Tokens and fixed responses" |
| `fixed` | Operations with a fixed response. Deprecated: use `seed` and `lists`. | "Tokens and fixed responses" |
| `scenarios` | A path (or a list of paths) of scenario files and directories. | "Scenario files" |
| `flows` | Flows from Arazzo workflows (deprecated). | "Flows from Arazzo workflows" |

Folly refuses to start, and lists every problem, when the configuration is not valid.

## Inputs

### API catalog

`https://docs.equinix.com/.well-known/api-catalog` is an RFC 9727 linkset (`application/linkset+json`). Each API has one `service-desc` link to an OpenAPI YAML file, for example `https://docs.equinix.com/api-catalog/fabricv4/openapi.yaml` (OpenAPI 3.0.3, 2.8 MB, server `https://api.equinix.com`). The catalog does not list any Arazzo documents. Most linked descriptions are OpenAPI 3.x files. Some are Swagger 2.0 files, and one entry (`emgv1`) is an AsyncAPI file. Folly supports OpenAPI 3.x only, so `folly sync` skips the other kinds and logs each skip. Arazzo does not list Swagger 2 as a source, and teams should move their APIs to OpenAPI 3.

### Arazzo documents (optional)

You need Arazzo documents only for flows. Resource state machines, tokens, fixed responses, and scenario files need none. Equinix does not publish Arazzo documents. This repository holds them in `flows/`. We write them by reading the client code (Terraform provider source) and the OpenAPI spec.

| File | Content |
|---|---|
| `flows/common/authenticate.arazzo.yaml` | `authenticate`: get a bearer token (`POST /oauth2/v1/token`, `client_credentials` grant). |
| `flows/fabric-cloud-router.arazzo.yaml` | Lifecycle of the `equinix_fabric_cloud_router` resource. It does not get a token. |

The token call is not part of a resource flow. The reason is in the provider code (`internal/config/config.go` and `extensions/equinixoauth2` in `equinix-sdk-go`). The provider has three ways to get a token:

| Method | Calls the token API? | Folly support |
|---|---|---|
| `client_credentials` through `equinixoauth2` (most common) | Yes. `POST /oauth2/v1/token`, when the provider needs its first token and again after the token expires. | Yes. Use `tokens` (see "Tokens and fixed responses"), or an `auth` scenario. |
| Static token (`EQUINIX_API_TOKEN`) | No | Works with no token setting |
| STS token exchange (`sts.eqix.equinix.com`) | Yes, but on the STS API (`stsv1` in the catalog) | Later |

The token call happens at a time that the resource flow does not control. A resource flow must not contain it.

Workflows in `fabric-cloud-router.arazzo.yaml`:

| Workflow | Calls |
|---|---|
| `provisionCloudRouter` | `createCloudRouter`, poll `getCloudRouterByUuid` until `PROVISIONED`, one more read |
| `updateCloudRouterName` | wait until `PROVISIONED`, `updateCloudRouterByUuid` (JSON Patch), poll until `PROVISIONED`, read |
| `deprovisionCloudRouter` | `deleteCloudRouterByUuid`, poll until `DEPROVISIONED` |
| `cloudRouterLifecycle` | the three workflows above in order (one Terraform apply, update, destroy cycle) |

Why this resource: it has all the client behavior that Folly must support. It has a create, an update, and a delete. Each change ends in a polling loop on the `state` field. The GET response changes between polls, and later requests reuse a value from an earlier response (`uuid`).

Source of the flow: `equinix/resource_fabric_cloud_router.go` in the provider. The `retryAfter` and `retryLimit` values in the flow describe the provider (30-second delay, 10-minute timeout). Folly ignores them.

Check the files with `redocly lint`. It validates the Arazzo structure only.

## Design

```
 API client (Terraform provider)
        |  HTTP
        v
+------------------------------------------------------------+
| Folly                                                      |
|                                                            |
|  Router ---> Rules ---> Flow engine ---> Response builder  |
|    |        (tokens,    (optional:      (Prism mock body,  |
|    |         fixed,      Arazzo state    resource store,   |
|    |         slot        machine,        state machines,   |
|    |         faults)     loops)          scenario slots)   |
|    v                                          |            |
|  Prism instance per spec  <---------------------+          |
|  (validate request, mock, validate response)               |
|                                                            |
|  Spec store (specs/ + lockfile)  <--  folly sync           |
+------------------------------------------------------------+
```

### Components

1. **Spec store and `folly sync`.** `folly sync` reads the catalog, downloads each `service-desc` file to `specs/`, and writes `specs/folly-specs.lock.json` with the URL and the SHA-256 checksum of each file. Folly starts from `specs/` and needs no network. If any download or check fails, `folly sync` changes nothing on disk.
2. **Router.** Folly chooses the spec by the method and the path of the request. It ignores the host, because the catalog APIs run on different hosts and none of them has a base path. If two specs have the same method and path, Folly refuses to start. If two specs match a path, the route with more fixed path segments wins.
3. **Prism.** Folly uses `@stoplight/prism-http` as a library, with one instance per spec. Prism validates the request, builds a mock response, and validates the response. Folly does not write its own validator.
4. **Rules.** Tokens and fixed responses from the configuration file, and the faults of scenario slots. They answer before any flow or the store.
5. **Resource store and state machines.** The store keeps the resources that clients create. A `resources` entry in the configuration file gives a collection a lifecycle and computed values. See "Resource state machines".
6. **Scenario instances.** They give each resource a slot, and the resource follows the lifecycle of its slot. See "Scenario files".
7. **Flow engine (deprecated).** It loads an Arazzo workflow and builds a state machine for one test. See "Flows from Arazzo workflows".
8. **Response builder.** It starts from the Prism mock body for the chosen status code. It then applies the store, the state machine, and (if a scenario owns the operation) the fields that the step criteria require. Prism validates the final body.

### Commands

```
folly sync  [--out specs] [--catalog <url>] [--only fabricv4,accesstokenv1]
folly check [--out specs]
folly serve [--out specs] [--only fabricv4,accesstokenv1] [--port 4010] [--host 127.0.0.1]
```

- `sync` downloads the specs. `--only` limits it to the named APIs.
- `check` compares the files in the spec directory with the lock file. It uses no network. It fails if a file is missing or changed.
- `serve` loads the specs, checks them against the lock file, and starts the mock server. `--config <file>` adds the configuration (state machines, tokens, fixed responses, scenario files, and flows). It uses no network. It listens on `127.0.0.1` unless you set `--host`. Point the client at it: the Terraform provider uses the `endpoint` argument (`EQUINIX_API_ENDPOINT`) for the API and `sts_endpoint` for STS. Folly logs each request and each Prism violation.
- `GET /__folly/health` answers 200 when Folly is ready. A CI job can wait for it.
- Responses that Folly sends for an invalid request or an unknown path are Prism problem-details responses. A path that no loaded spec describes gets a 404.

### Resource state machines (prototype)

A `resources` entry describes how the resources of one collection behave, in any order of calls. It is a state machine that you write in the configuration file. It needs no Arazzo workflow. (A scenario, by contrast, describes the calls of one test, in order.)

```yaml
resources:
  - name: route-aggregation-rule
    collection: POST /fabric/v4/routeAggregations/{routeAggregationId}/routeAggregationRules
    onCreate: { state: PROVISIONING }       # values that a new resource gets
    lifecycle:
      PROVISIONING:   { after: { reads: 1 }, to: PROVISIONED }
      PROVISIONED:    { onUpdate: PROVISIONING, onDelete: DEPROVISIONING }
      DEPROVISIONING: { after: { reads: 1 }, to: gone }
    gone: { errorCode: EQ-3044402 }         # the error code of the 404 that a gone resource gets
```

- `collection` is the `POST` operation that creates the resources. Folly must keep resources for it (see "Resources and the store").
- `stateProperty` is the property that holds the state. The default is `state`. It can also be a JSON pointer to a nested property, for example `/operation/equinixStatus`. Folly then reads and writes the state there, and `onCreate` must set it (`onCreate: { operation: { equinixStatus: PROVISIONING } }`).
- `onCreate` sets the values of a new resource. An object merges with the object of the request, and the values of `onCreate` win. Any other value replaces the value of the request. `defaults` has the same form, but a value of `defaults` applies only when the request does not send it: `defaults: { notMatchedRuleAction: DENY, location: { region: AMER } }`.
- `after: { reads: N }, to: S`: after N reads in this state, the resource moves to `S`. The N reads still show the old state.
- `after: { duration: 90s }, to: S`: after the resource has been in this state for that time, it moves to `S`, whatever the number of reads. A rule has `reads` or `duration`, not both. A chain of timed states moves at the exact times, so it does not depend on when a client reads. `gone` is the end of a lifecycle: a read gets the 404 of the spec, with the `errorCode` of `gone` in the first error.
- `onDelete` and `onUpdate` (a PATCH or a PUT) set the state after that call. A state without an `after` rule stays until a call changes it. A resource without `onDelete` for its state is deleted as for a resource without a lifecycle.
- A create under a parent (the collection path is under the item path of another resource type) gets a 404 when the parent does not exist or is gone.
- The status codes are the ones that the spec documents for each operation.
- A `resources` entry and a flow can share an operation. A flow that accepts a request (by its `match` rule, or by the run that owns the id) answers it. A request that no scenario accepts goes to the store.
- `compute` adds the values that the API computes from the request, to a new resource and again after a PUT or a PATCH. `each` is a JSON pointer to a list in the resource. For each item, `lookup: <property>` with a `table` copies the values of the table entry that the property selects, and `generate: <property>` sets a new UUID when the item has no value there:

  `from` with `copy` builds the list first, for a value that the API derives from other values in the request. `from` is a JSON pointer to another list, and `copy` maps a property name to a JSON pointer in each item of that list. Equal items count once:

  ```yaml
  compute:
    - each: /metros                          # the list to build
      from: /ports                           # one item for each port
      copy: { code: /location/metroCode }    # with the metro code of the port
      lookup: code
      table: { SV: { name: Silicon Valley, displayName: Silicon Valley } }
    - each: /accessPointTypeConfigs
      generate: uuid
  ```

  `at` with `lookup`, `seeds`, `by`, and `copy` sets values of one object from seeded data, for a value that the API derives from a code in the request. `at` is a JSON pointer to an object in the resource, and `lookup` is a property of that object. `seeds` is the name of a `resources` entry that has seeds, and `by` is the property of a seed that `lookup` must equal. `copy` maps a property name of the object to a JSON pointer in the seed. The values replace the values of the object, in a new resource and again after a PUT or a PATCH. An object with no `lookup` value, or with no matching seed, does not change. Folly refuses to start when no entry of that name has seeds:

  ```yaml
  resources:
    - name: metro
      key: code
      seed:
        - body: { code: SV, name: Silicon Valley, region: AMER }
    - name: cloud-router
      collection: POST /fabric/v4/routers
      compute:
        - at: /location
          lookup: metroCode
          seeds: metro
          by: code
          copy: { metroName: /name, region: /region }
  ```

### Seeds and list rules (prototype)

A `resources` entry can also say which resources exist when Folly starts (`seed`), and what the list and search operations return (`lists`).

```yaml
resources:
  - name: account
    key: accountUcmId                  # an entry with no create operation: the property that holds the id of each seed
    seed:
      - body: { accountUcmId: 92D27009-EA33-4b60-B4FB-D3C4ED589649, accountName: one, accountNumber: 1, accountStatus: ACTIVE, metros: [SV, DC] }
      - body: { accountUcmId: 82D27009-EA33-4b60-B4FB-D3C4ED589649, accountName: two, accountNumber: 2, accountStatus: ACTIVE, metros: [DC] }
    lists:
      - operation: GET /ne/v1/accounts/{metro}
        when: { path: { metro: SV } }  # when the request looks like this ...
        return: [92D27009-EA33-4b60-B4FB-D3C4ED589649]   # ... return these resources
      - operation: GET /ne/v1/accounts/{metro}
        when: { path: { metro: DC } }
        return: all
```

- **Seeds.** A seed goes straight into the store. No create operation runs. Every seed must give the id: the property that the URL of the resource uses (for an entry with `item` or `collection`, Folly finds it in the spec), or `key` for an entry with neither `item` nor `collection`. Folly refuses to start when a seed has no id, when two seeds have the same id, or when a seed does not match the read response of the spec. A seed gets the same behavior as a created resource: reads, `ETag`, changes, deletes, and the state machine of its entry. A seed under a parent gives `path: { <parent parameter>: <value> }` next to `body`.
- **`item`, `collection`, or `key`.** An entry has `item` (the path of one resource that the spec reads), `collection` (a `POST` operation that Folly keeps resources for), or `key` alone (seeds and lists only, for a list that has no path for one resource, such as the accounts of a metro).
- **`item`.** A resource that the spec reads can have seeds, whether or not any operation creates it. Reference data such as a metro or a router package is an example. Name the path of one resource, and the seeds fill it:

  ```yaml
  resources:
    - name: metro
      item: /fabric/v4/metros/{metroCode}
      seed:
        - body: { code: SV, name: Silicon Valley, type: XF_METRO, region: AMER, href: https://api.equinix.com/fabric/v4/metros/SV }
      lists:
        - operation: GET /fabric/v4/metros
          return: all
    - name: router-package
      item: /fabric/v4/routerPackages/{routerPackageCode}
      key: code                                  # the property that holds the id, when Folly cannot find it
      seed:
        - body: { code: STANDARD, type: ROUTER_PACKAGE }
  ```

  - **Same store.** A seed of an `item` entry is a resource like any other. A read, a list, `ETag`, a change, a delete, and a lifecycle work as they do for a resource that a client creates. A read of an id that no seed has gets the 404 of the spec.
  - **Collection.** Folly takes the collection path from the item path (the path without its last segment). A `lists` rule names the `GET` of that collection.
  - **Id property.** Folly finds it in the example of the read response: the property whose value ends the `href`. If the spec has no such example, Folly refuses to start and asks for `key`.
  - **Creates.** An `item` entry works for a resource that a `POST` creates too. Folly then uses the create operation as usual. A scenario slot needs a `POST`, so a slot cannot name a collection that only has an `item` entry.
  - **Media type.** Folly checks each seed against the success response with the media type that the spec declares. Some specs declare `application/json; charset=UTF-8`.
- **`collection` with `key`.** Some collections have a `POST` and a `GET` list, but the spec has no path for one resource (for example the notes of a LOA). Folly cannot find such a collection by itself, because it cannot tell it from an operation like a search. Name it with both keys:

  ```yaml
  resources:
    - name: loa-note
      collection: POST /fabric/v4/loas/{loaId}/notes
      key: uuid                      # the property that holds the id
      lists:
        - operation: GET /fabric/v4/loas/{loaId}/notes
          return: all
  ```

  A create then returns the request values with a new id (a `uuid` in `key`), the same as for other resources, and the new resource shows in the list of its parent. A client cannot read, change, or delete one resource, because the spec has no operation for it. The create response has no `Location` header. `lifecycle` and `gone` are not allowed. Folly refuses to start when the spec has a path for one resource of the collection (remove `key`), or when no spec has the `POST`.
- **List rules.** `operation` is a `GET` or a `POST` (a search). `return` is `all` or a list of ids. For a collection under a parent, `all` returns the resources of the parent in the path. A resource that is gone is left out. A resource in a deleted state stays in. An id that does not exist gets a `warn` in the log.
- **`from`.** A list under one resource can come from a property of that resource, with no seed of its own. An example is the metros of a service profile. The profile has a `metros` property, and `GET /serviceProfiles/{serviceProfileId}/metros` lists the same objects. Put the rule in the entry of the parent, and name the property with a JSON pointer in place of `return`:

  ```yaml
  resources:
    - name: service-profile
      collection: POST /fabric/v4/serviceProfiles
      lists:
        - operation: GET /fabric/v4/serviceProfiles/{serviceProfileId}/metros
          from: /metros
  ```

  The path of the operation must have the id parameter of the parent (`{serviceProfileId}`). Folly reads the stored profile that the path names, takes the list at `/metros`, honors `offset` and `limit`, sets `pagination.total`, and checks the response against the spec. A seeded profile and a profile that a client created both work, because the list is the property of the stored resource. A profile without the property gives an empty list, and a profile that does not exist gets the 404 of the spec. `from` is not allowed in a scenario file.
- **`when`.** A `match` rule (`body`, `query`, `header`, and `path`). The first rule that the request satisfies answers. A rule with no `when` takes every request that no earlier rule took. When no rule matches, the request goes the plain way (the store and the spec example, as without list rules). Folly logs a `warn` that names the reason for each rule.
- **The response.** Folly asks Prism for the example response, puts the resources in its list (the body, or `/data`, or the first list property, or the JSON pointer in `items`), and honors `offset` and `limit` of the query. It sets `pagination.total` to the real number of resources. It then checks the response against the spec. A seed that does not fit gets Prism's `VIOLATIONS` response (500).
- **Filters and sorting.** Folly does not filter or sort. A query parameter or a body value that no `when` names is ignored, and Folly logs a `warn` that names it. The order is the order of the store: seeds first, then the resources that clients created.

### Scenario files (prototype)

A scenario file describes the resources of one test, and the requests that return them. Folly can run many instances of many scenarios at the same time, so tests can run in parallel against one Folly, each with its own outcome. A root configuration file names the directory of scenario files:

```yaml
# folly.yaml (the root file)
specs: ./specs
tokens:
  - operation: POST /oauth2/v1/token
requireToken: true
scenarios: ./scenarios        # a directory (or a file, or a list of both)
```

```yaml
# scenarios/router-provisions.yaml
name: router-provisions
resources:
  router:                     # a slot: you choose the name
    collection: POST /fabric/v4/routers
    when: { body: { /name: { regex: '^tfacc-ok' } } }
    onCreate: { state: PROVISIONING }
    lifecycle:
      PROVISIONING: { after: { duration: 90s }, to: PROVISIONED }
lists:
  - operation: POST /fabric/v4/routers/search
    when: { body: { /filter/values/0: $router.name } }
    return: [$router]
```

```yaml
# scenarios/router-stuck.yaml
name: router-stuck
resources:
  router:
    collection: POST /fabric/v4/routers
    when: { body: { /name: { regex: '^tfacc-stuck' } } }
    onCreate: { state: PROVISIONING }     # no lifecycle: the router stays PROVISIONING
lists:
  - operation: POST /fabric/v4/routers/search
    when: { body: { /filter/values/0: $router.name } }
    return: [$router]
```

- **Files.** `scenarios` is a path or a list of paths. A directory gives every `.yaml` and `.yml` file in it, in the order of the names. A file has a `name` (unique), `resources`, and `lists`. The root file keeps what is the same for all tests (`specs`, `tokens`, `requireToken`, and the other root settings).
- **Slots.** Each key under `resources` is a slot. You choose the name. It does not have to match a resource type. A slot has `collection` (the `POST` operation that creates its resource), an optional `when`, and the same `onCreate`, `lifecycle`, `gone`, `compute`, and `stateProperty` as a root `resources` entry.
- **Instances.** A create request that the first slot of a scenario takes starts an instance. A create request that another slot takes fills that slot in the oldest instance where it is empty. A slot with no `when` takes any create request for its collection. Slots with no `when`, in one instance, fill in the order of the requests. Tests that run in parallel need a `when` that tells their requests apart (for example a name). Two slots of one scenario that cannot be told apart make Folly refuse to start.
- **Lifecycle.** A resource follows the lifecycle of its slot for reads, changes, and deletes. A resource that no slot took follows the root settings.
- **References.** `$router` is the id of the resource in the slot `router` of the same instance. `$router.name` is a property of that resource (`$router.location.metroCode` for a nested property). A reference can be a value in `when`, so a request ties itself to one instance, and it can be an item of `return`. A reference to an empty slot has no value: a `when` that uses it does not match, and a `return` leaves it out.
- **Faults.** A slot can have `faults`. A fault makes requests for the resource in that slot fail with a status that the operation documents:

  ```yaml
  resources:
    router:
      collection: POST /fabric/v4/routers
      when: { body: { /name: { regex: '^tfacc-update-fails' } } }
      faults:
        - on: update          # create, read, update (PATCH or PUT), or delete
          status: 503         # default: the lowest documented 4xx other than 401 and 403, or else the lowest 5xx
          skip: 0             # let the first N requests succeed
          times: 1            # then fail this many requests (default: every request)
          when: { body: { /name: boom } }   # optional: count only the requests that match
  ```

  A fault applies only to the resource in its slot, so it never fails the requests of other tests. The count of `skip` and `times` is for each instance, except for `create`: no instance exists yet, so the count is for the slot. A create that fails fills no slot and starts no instance, so a retry that succeeds starts it. Folly refuses to start when a status is not documented, or when the collection has no operation for the role. A request that is not valid for the spec gets Prism's error response, not the fault.
- **Lists.** `lists` has the same keys as in a `resources` entry, but `return` is a list of references (and ids), and each list names the resources of one collection. A list rule of an instance comes before the list rules of the root. When more than one instance can answer, Folly uses the oldest and logs a `warn`.
- **Other requests.** A request that no scenario takes goes the normal way: the root settings, the store, Prism, and the spec example. Folly logs a `warn` when a list rule exists for the operation and none takes the request.

### Tokens and fixed responses (prototype)

None of these needs a workflow.

- **Tokens.** `tokens` names the operations that issue tokens. Folly answers a request to one of them with the example of the spec and a new, unique token in its `access_token`. The success response of the operation must have an `access_token`, or Folly refuses to start. Folly does not find token operations by itself: an operation that `tokens` does not name gets the plain example. With `requireToken: true`, every other request needs a token that Folly issued, or it gets the 401 of the spec. A token that a scenario issued does not count, and `requireToken` needs at least one operation in `tokens`. Folly has no support yet for a token exchange (STS).

  ```yaml
  tokens:
    - operation: POST /oauth2/v1/token
  requireToken: true
  ```
- **Fixed responses (deprecated).** `fixed` makes an operation answer every request with the same response. Folly does not check the body against the spec, and it logs a `warn` at start. Use `seed` and `lists` instead (see "Seeds and list rules").

  ```yaml
  fixed:
    - operation: GET /ne/v1/accounts/{metro}
      status: 200            # default: 200
      headers: { x-example: a }
      body: { accounts: [] }
  ```

### Flows from Arazzo workflows (the old kind of scenario)

> **Optional, and it can change.** Arazzo describes a client, and Folly is a server. We can deprecate or remove flow support. New tests should use the settings above where they can: resource state machines, tokens, fixed responses, and faults. The client tests in this repository still use flows.

A flow replays the calls of one test, in order. Folly acts as the server side of the workflow. The Arazzo document describes what a client does. Folly turns each step into an expected request and a planned response.

| Arazzo element | Folly behavior |
|---|---|
| `steps` in order | The expected sequence of requests. Nested `workflowId` steps are expanded in place. |
| `operationId` | Matches the incoming method and path (through the OpenAPI source description). The `url` of the source description must be a URL that `folly sync` wrote to the lock file. |
| `parameters` and `requestBody` | Folly compares a request value only when it knows the expected value: an earlier response of Folly (`$steps.*.outputs.*`) or an input that the configuration sets. A literal in a flow is an example, and Folly does not enforce it. |
| `successCriteria` | The response to send when the step succeeds. Folly asks Prism for the response with the status code of the criteria, and sets the body fields that the criteria name. |
| `onFailure` with `type: retry` and `criteria` | A loop. Folly sends a response that matches the retry `criteria` until the configured count or time ends the loop (see "Flow configuration"). It then sends a response that matches `successCriteria`. |
| `outputs` | Folly records the values from the response that it sent. Later steps use them. |
| `retryAfter`, `retryLimit` | Ignored. Folly does not wait, and it makes no assumption about how many polls the client sends in a given time. |

Supported conditions: `$statusCode == <number>` and `$response.body#/<json-pointer> == <literal | $inputs.* | $steps.*.outputs.* | $request.*>`. `$request.body#/<json-pointer>` and `$request.path.<name>`, `$request.query.<name>`, `$request.header.<name>` read the request that the client sent. A criterion such as `$response.body#/name == $request.body#/name` makes the mock echo the value, and a step output such as `name: $request.body#/name` lets a later criterion echo it again. Real clients need this: a client can compare the API response with its own configuration. Each criteria list must contain a `$statusCode` condition for a status that the operation documents. Folly refuses to start, and names the problem, when a workflow uses anything else: `goto` or `end` actions, `onSuccess`, `operationPath`, other criteria types, other operators, or other runtime expressions.

What the client gets:

| Request | Response |
|---|---|
| The next expected request of a run, or a create request that starts a run | The planned response. The run moves on, except while a loop answers "keep waiting". |
| A request that is not valid for the spec | Prism's response for that request (see "Validation behavior"). The flow does not move on. |
| A wrong operation, a wrong value that Folly knows, an id that no run owns, a create request that no `match` rule accepts, or a call after the workflow has finished | The 422 problem-details response that Prism generates (`UNPROCESSABLE_ENTITY`), with the differences in `validation`. No run moves on. |
| A bearer token that the `auth` flow did not issue | The documented 401 of the operation, or a generated 401. |

### Flow configuration

The `flows` key of the configuration file lists flows. Each flow selects one Arazzo workflow. The token flow and the resource flow are separate flows. `examples/cloud-router.folly.yaml` is a complete example for the Cloud Router flows:

```yaml
specs: ../specs             # the directory that `folly sync` wrote, relative to this file
# stateful: false           # optional: do not keep the resources that clients create
flows:
  - name: auth
    flow: ../flows/common/authenticate.arazzo.yaml
    workflow: authenticate

  - name: cloud-router
    flow: ../flows/fabric-cloud-router.arazzo.yaml
    workflow: cloudRouterLifecycle
    auth: auth               # accept only bearer tokens that the "auth" flow issued
    inputs:                  # Folly checks these values in the client requests
      name: test-router
      newName: test-router-renamed
      packageCode: LAB
      metroCode: AM
      projectId: 44f4c4f8-2f39-494e-838c-d8e640591be5
      notificationEmails: [test@example.com]
    outcome: success
    loops:                   # one entry for every polling step
      provisionCloudRouter.waitProvisioned: { iterations: 3 }
      updateCloudRouterName.waitReady: { iterations: 0 }
      updateCloudRouterName.waitUpdated: { duration: 90s }
      deprovisionCloudRouter.waitDeprovisioned: { iterations: 2 }
```

Start the server with `folly serve --config examples/cloud-router.folly.yaml`. Folly refuses to start, and lists every problem, when a flow or the configuration is not valid.

Rules for flows:
- **Auth flow.** A workflow with one step and no loop repeats. The client can call the token endpoint any number of times, at any time, and Folly answers each call. The token step must have an output `accessToken: $response.body#/<field>`. Folly puts a new, unique token in that field of each response.
- **`auth:` binding.** If a flow has `auth: <name>`, every request for that flow must carry a bearer token that the named flow issued. Any issued token is valid, so a client can get a new token between two steps. If `auth:` is absent, Folly accepts any bearer token that Prism's security check accepts. This covers a client that uses a static token.
- **Tolerant reads.** A flow with `tolerantReads: true` answers a `GET` that is not the next step from the resource store, and the flow does not move on. A test framework can send reads that the flow does not list (for example a refresh between the steps of a test). Without it, Folly answers 422 for such a read when the flow lists the operation. A write that is not the next step always gets the 422.
- **Runs.** A flow is a template. Each create request that it accepts starts a **run** of its workflow, and a run has its own position, its own loop counters, and its own step outputs. Many runs can be active at the same time, so several clients (for example the tests of a test suite that run in parallel) can use one Folly. A request after the first goes to the run that expects it: the id in the path, and the other values that the flow knows, tell the runs apart. A run that has finished is removed, and the next create request starts a new run.
- **`match`.** An operation (method and path) can belong to only one flow, unless every flow that uses it has a `match` rule. The rule says which create request starts a run of the flow. It can test values of the request body (JSON pointers), the query, and the headers:

  ```yaml
  - name: network
    workflow: networkLifecycle
    match:
      body: { /name: Ipwan_tf_acc_PFCR }
  - name: network-mixed
    workflow: networkCreateDestroy
    match:
      body: { /name: Tf_Network_PFCR }
  ```

  A value can also be a regular expression, in the form `{ regex: <pattern> }`. The pattern is a JavaScript regular expression without flags. It must match the value (as text) in any position, so use `^` and `$` to match the whole value. This works in `body`, `query`, and `header`. A value that has any other form is a plain value. Use a regex for a name with a random part:

  ```yaml
  match:
    body: { /name: { regex: '^tfacc-[A-Za-z0-9]{6}$' } }
  ```

  If no flow accepts a create request, Folly answers 422 and names the rule that each flow did not meet. Folly refuses to start when two flows share an operation and one of them has no `match`. An operation that no flow uses gets the plain Prism response from the spec examples.
- **Steps that tie to a run.** Every step after the first needs a path parameter with a value from an earlier step or an input (for example `$steps.createRouter.outputs.routerId`). Without it Folly cannot tell which run the request belongs to, and it refuses to start. A workflow with one step and no loop (a token request, or a data source) needs none: it has no runs to tell apart.
- **Loops.** `loops` has one entry for every polling step, named `<workflowId>.<stepId>`. Folly refuses to start if an entry is missing or names a step that does not poll. There is no default, so a loop cannot run for ever by accident. An entry has one of two forms:
  - `iterations: N`: the client receives N "keep waiting" responses and then the "done" response, and Folly counts requests only. `iterations: 0` answers "done" at once.
  - `duration: <time>` (for example `90s`): the client receives "keep waiting" responses until the time has passed, and then the "done" response. The time starts at the first request to the polling step. Folly does not predict or check how many requests arrive in that time.
    - *Tradeoff.* The clock could instead start at the request that began the change (for example the create call). That start would match a real API more closely, because a real change takes time from the create call and not from the first poll. It would also need a link between the polling step and the step that began the change, and Arazzo does not state that link. A client that polls late sees a longer wait (measured from the create call) than a real API would give, so a test that depends on the total time since the create call can pass or fail for the wrong reason. We chose the simple rule for the first version. We can add a `since: <stepId>` option later.
- **Outcome.** `outcome: success` is the default. `outcome: failure` makes one step fail:

  ```yaml
      outcome: failure
      failAt: provisionCloudRouter.createRouter   # <workflowId>.<stepId>
      failWith: 400                               # optional
  ```

  - The steps before `failAt` succeed, with the loops that `loops` sets. The step `failAt` answers with a failure response, every time the client sends the request. The flow does not move on, so the client cannot reach the later steps. A request for a later step gets the 422 response.
  - `failWith` is a status code from 400 to 599 that the operation documents. If it is absent, Folly uses the lowest documented 4xx code other than 401 and 403, or else the lowest documented 5xx code. If the operation documents none of these, Folly refuses to start.
  - The failure response is the example that the spec gives for that status. The text of the example does not always describe the real cause (see "Prism behavior" in `DEVELOPMENT.md`).
  - `failAt` can name a polling step. The step then fails at the first request, and the loop does not run.
  - `loops` needs entries only for the polling steps that the client can reach, which are the polling steps before `failAt`.
  - `failAt` can be absent when the workflow has one step. A failure outcome on the token flow makes every token call fail, so the client never gets a token. This tests how the client handles a failed login.
  - Folly still checks the request before it sends a failure response, as for any step.

### How responses are produced

Rules (tokens, fixed responses, and faults of scenario slots) can answer before any of these steps. See "How Folly answers a request". Otherwise Folly builds a response in three steps:

1. **Prism** gives the example response that the spec has for the status code.
2. **The resource store** makes the response consistent for the whole run of Folly (see below). A `resources` entry adds its state machine and its computed values here.
3. **A scenario**, if one owns the operation, sets the status code and the fields that the flow names (`state`, and the values that a criterion copies from the request or from an earlier step).

An operation that no scenario uses goes through steps 1 and 2 only.

#### Resources and the store

Folly keeps the resources that clients create, in memory, until it stops. A resource also keeps the values that a scenario sets in a response (the `state`, for example), so a later read returns the state that the client last saw:

| Request | Response |
|---|---|
| A create (`POST` to a collection) | A new resource. Folly generates a new id (a new UUID for an id with the `uuid` format) and writes it in the links of the body (`href`). The values that the request sent replace the values of the example. The values that the request did not send come from the example. |
| A read of one resource | The stored values, the same as the create response (and as the last change). An id that Folly did not create gets the 404 that the spec documents. |
| `PATCH` | A JSON Patch (an array) or a merge patch (an object) changes the stored resource. A patch that cannot be applied gets a 422. |
| `PUT` | The values of the request replace the stored values. |
| `ETag` header | When the spec documents an `ETag` header on a read, a `PATCH`, or a `PUT`, Folly sends the revision of the resource: 1 after the create, and 1 more for each change. |
| `DELETE` | If the read response of the spec lists a deleted state in `state` or `status` (`DEPROVISIONED`, `DELETED`, `TERMINATED`, `REMOVED`, `DECOMMISSIONED`, or `CANCELED`), the resource gets that state and a later read returns it. Otherwise the resource is gone and a later read gets the 404. A state machine or a scenario can decide differently (for example `DEPROVISIONING`). |

Folly finds the resource types in the specs. A type is a `POST` operation on a collection path (`/routers`) that returns a JSON body, and exactly one path with one more path parameter (`/routers/{routerId}`) that has a `GET`, `PUT`, `PATCH`, or `DELETE`. A path with only a `POST` (for example a file upload to a device) is not a resource. At startup Folly asks Prism for a sample of each success response of the create operation, and it uses the first status whose body has an id property: the property whose value ends the `href` of the body, or `uuid`, or `id`. This matters for an operation that documents more than one success status. Folly then answers a create with that status (for example 201 or 202), because the other status can describe the request and not the resource. A type for which Folly finds no id property keeps no resources, and every operation on it returns the spec example. Folly logs these types at startup. A list or search response comes from the store only for an operation that a list rule names (see "Seeds and list rules"). Other list responses are the spec example.

For a type that Folly keeps, a resource that was not created in this run does not exist: a read of an unknown id gets the documented 404. Set `stateful: false` in the configuration file to turn the store off. Every response is then the spec example, plus what a scenario sets.

A criterion can also set a value that the real API computes and the request does not carry, for example `$response.body#/changeLog/createdBy == 'folly'`. This is the way to give a test the values that it checks. A path with a number (`#/accounts/0/accountName`) creates an array. Folly checks the response against the spec, so a value that the spec does not allow (for example a status that is not in the enum) makes Folly answer with a 500 problem response and log the violation. Properties that the spec does not list are allowed, so a flow can also write the shape that a real client reads when the spec differs from the real API.

### Validation behavior

Folly uses Prism for validation. Prism behaves as follows:

- **Invalid request.** Prism looks in the spec for a documented response in this order: 422 then 400 (415, 422, 400 for a wrong content type, and 401 for a security failure). It sends the first one that the operation documents, with the example body from the spec. If the operation documents none of them, Prism generates a 422 problem-details response. For `createCloudRouter` the client gets the documented 400. For `getCloudRouterByUuid` the client gets a generated 422. Prism lists the real violations in `validations.input`, and Folly logs them.
- **Invalid response.** In mock mode Prism only reports a violation in `validations.output`. It still sends the response. Folly does the same for a response that comes straight from the spec examples: it sends the response and logs a warning. Some catalog examples do not match their own schema, and the client must still get a response. Folly also validates a response that it builds itself (a scenario changes the body, see "How Folly reads an Arazzo workflow"). A violation in such a response means that the flow or the spec has an error. Folly then sends Prism's `VIOLATIONS` problem-details response (status 500) with the violations, and logs them.
- **Unknown path.** Prism returns a 404 error (`NO_PATH_MATCHED_ERROR`).
- There is no warn mode and no 418 response.

## Client tests

`client-tests/` holds tests that run real API clients against Folly. Both need Go and the specs from `folly sync`. The script clones the provider source at the version in `client-tests/terraform-provider/PROVIDER_REF`, and it starts Folly for each run.

- `npm run test:terraform-provider` runs the code of the Equinix Terraform provider against the Cloud Router flows. It calls the create, update, and delete functions of `equinix_fabric_cloud_router`. It runs Folly once for each case (`folly.yaml` is the success case, and `folly.<case>.yaml` is a failure case). The success case uses flows. The failure cases use scenario files with a slot fault (`client-tests/terraform-provider/scenarios/`). The success case takes about four minutes, because the provider waits 30 seconds before each poll.
- `npm run test:terraform-acceptance` runs the upstream acceptance test of the provider that `client-tests/terraform-provider/acceptance-tests.txt` lists. It runs it the way the provider's CI does: `TF_ACC=1 go test`, with `EQUINIX_API_ENDPOINT` pointing at Folly. Folly runs the scenarios of each case in `acceptance-cases.json`: the success case (the token scenario and the `terraformAcceptanceCycle` flow with polling loops), and two failure cases. A failure case passes when the test fails with the error that the scenario sends. The runner prints the scenario trace of each case. The test framework downloads the Terraform CLI on its first run.

## License

Folly uses the [MIT License](LICENSE).

[^1]: https://en.wikipedia.org/wiki/Folly
