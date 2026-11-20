# Folly

Sometimes you need something that only _looks_ like a fortress.[^1]

Folly is a mock API, generated from standard API specifications (currently OpenAPI-only), that can set up mock scenarios based on manual configuration or Arazzo specifications.

Folly mocks the Equinix APIs. Its goal is integration tests for API clients, for example the [Equinix Terraform provider](https://github.com/equinix/terraform-provider-equinix). A test selects an Arazzo workflow and an outcome. Folly then answers the client's calls in the order that the workflow describes.

> **Status:** design and example Arazzo flows. The server does not exist yet. See [DEVELOPMENT.md](DEVELOPMENT.md) for the plan.

## Scope of the first version

| In scope | Not in scope (later) |
|---|---|
| Specs from the Equinix API catalog | Explicit mock configuration (hand-written paths and bodies) |
| Mock scenarios from Arazzo workflows | Warn-only mode for validation mismatches |
| Success and failure outcomes | A 418 response for mismatches |
| Loop control (a count of polls, or a time, before the loop ends) | Parallel sessions |
| Token flow as its own scenario (`client_credentials`) | STS token exchange |
| Prism request and response validation, Prism failure behavior | Specs other than OpenAPI 3.x (Swagger 2, AsyncAPI) |

Folly does not invent new failure modes. When a request or response does not match the spec, Folly uses the behavior and the error templates of Prism. See "Validation behavior".

## Inputs

### API catalog

`https://docs.equinix.com/.well-known/api-catalog` is an RFC 9727 linkset (`application/linkset+json`). Each API has one `service-desc` link to an OpenAPI YAML file, for example `https://docs.equinix.com/api-catalog/fabricv4/openapi.yaml` (OpenAPI 3.0.3, 2.8 MB, server `https://api.equinix.com`). The catalog does not list any Arazzo documents. Most linked descriptions are OpenAPI 3.x files. Some are Swagger 2.0 files, and one entry (`emgv1`) is an AsyncAPI file. Folly supports OpenAPI 3.x only, so `folly sync` skips the other kinds and logs each skip. Arazzo does not list Swagger 2 as a source, and teams should move their APIs to OpenAPI 3.

### Arazzo documents

Equinix does not publish Arazzo documents. This repository holds them in `flows/`. We write them by reading the client code (Terraform provider source) and the OpenAPI spec.

| File | Content |
|---|---|
| `flows/common/authenticate.arazzo.yaml` | `authenticate`: get a bearer token (`POST /oauth2/v1/token`, `client_credentials` grant). |
| `flows/fabric-cloud-router.arazzo.yaml` | Lifecycle of the `equinix_fabric_cloud_router` resource. It does not get a token. |

Authentication is a separate flow, and Folly mocks it as a separate scenario. The reason is in the provider code (`internal/config/config.go` and `extensions/equinixoauth2` in `equinix-sdk-go`). The provider has three ways to get a token:

| Method | Calls the token API? | Folly support |
|---|---|---|
| `client_credentials` through `equinixoauth2` (most common) | Yes. `POST /oauth2/v1/token`, when the provider needs its first token and again after the token expires. | First version |
| Static token (`EQUINIX_API_TOKEN`) | No | Works with no auth scenario |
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
|  Router ---> Scenario engine ---> Response builder         |
|    |         (Arazzo state         (Prism mock body,       |
|    |          machine, loops)       patched by criteria)   |
|    v                                      |                |
|  Prism instance per spec  <---------------+                |
|  (validate request, mock, validate response)               |
|                                                            |
|  Spec store (specs/ + lockfile)  <--  folly sync           |
+------------------------------------------------------------+
```

### Components

1. **Spec store and `folly sync`.** `folly sync` reads the catalog, downloads each `service-desc` file to `specs/`, and writes `specs/folly-specs.lock.json` with the URL and the SHA-256 checksum of each file. Folly starts from `specs/` and needs no network. If any download or check fails, `folly sync` changes nothing on disk.
2. **Router.** Folly chooses the spec by the method and the path of the request. It ignores the host, because the catalog APIs run on different hosts and none of them has a base path. If two specs have the same method and path, Folly refuses to start. If two specs match a path, the route with more fixed path segments wins.
3. **Prism.** Folly uses `@stoplight/prism-http` as a library, with one instance per spec. Prism validates the request, builds a mock response, and validates the response. Folly does not write its own validator.
4. **Scenario engine.** It loads the Arazzo workflow and builds a state machine. See the next section.
5. **Response builder.** It starts from the Prism mock body for the chosen status code. It then sets the fields that the step criteria require (for example `state`), and it keeps values consistent across steps (for example `uuid`). Prism validates the final body.

### Commands

```
folly sync  [--out specs] [--catalog <url>] [--only fabricv4,accesstokenv1]
folly check [--out specs]
folly serve [--out specs] [--only fabricv4,accesstokenv1] [--port 4010] [--host 127.0.0.1]
```

- `sync` downloads the specs. `--only` limits it to the named APIs.
- `check` compares the files in the spec directory with the lock file. It uses no network. It fails if a file is missing or changed.
- `serve` loads the specs, checks them against the lock file, and starts the mock server. It uses no network. It listens on `127.0.0.1` unless you set `--host`. Point the client at it: the Terraform provider uses the `endpoint` argument (`EQUINIX_API_ENDPOINT`) for the API and `sts_endpoint` for STS. Folly logs each request and each Prism violation.
- Responses that Folly sends for an invalid request or an unknown path are Prism problem-details responses. A path that no loaded spec describes gets a 404.

### How Folly reads an Arazzo workflow

Folly acts as the server side of the workflow. The Arazzo document describes what a client does. Folly turns each step into an expected request and a planned response.

| Arazzo element | Folly behavior |
|---|---|
| `steps` in order | The expected sequence of requests. Nested `workflowId` steps are expanded in place. |
| `operationId` | Matches the incoming method and path (through the OpenAPI source description). |
| `parameters` with `$steps.*.outputs.*` | The incoming path, query, and header values must equal the earlier output. |
| `successCriteria` | The response to send in the **success** outcome. Folly sets the status code and body fields so that the criteria are true. |
| `onFailure` with `type: retry` and `criteria` | A loop. Folly sends a response that matches the retry `criteria` until the configured count or time ends the loop (see "Scenario configuration"). It then sends a response that matches `successCriteria`. |
| `outputs` | Folly records the values from the response that it sent. Later steps use them. |
| `retryAfter`, `retryLimit` | Ignored. Folly does not wait, and it makes no assumption about how many polls the client sends in a given time. |

Supported criteria in the first version: `$statusCode == <number>` and `$response.body#/<json-pointer> == <literal | $inputs.* | $steps.*.outputs.*>`. Folly stops at startup with a clear message when a workflow uses any other criteria type.

A request that does not match the current expected step (wrong operation, wrong path value, or a call after the workflow ended) gets the 422 problem-details response that Prism generates for an invalid request (`UNPROCESSABLE_ENTITY`). Folly always generates this response and does not look for a documented 400 or 422 in the spec.

### Scenario configuration

A YAML file lists scenarios. Each scenario selects one Arazzo workflow and one outcome. The token flow and the resource flow are separate scenarios:

```yaml
specs: ./specs              # from `folly sync`
scenarios:
  - name: auth
    flow: ./flows/common/authenticate.arazzo.yaml
    workflow: authenticate
    outcome: success         # success | failure

  - name: cloud-router
    flow: ./flows/fabric-cloud-router.arazzo.yaml
    workflow: cloudRouterLifecycle
    auth: auth               # accept only tokens that the "auth" scenario issued
    inputs:                  # values that the workflow reads as $inputs
      name: test-router
      newName: test-router-renamed
      packageCode: LAB
      metroCode: AM
      projectId: 44f4c4f8-2f39-494e-838c-d8e640591be5
      notificationEmails: [test@example.com]
    outcome: success
    loops:                   # required for every polling step in the workflow
      provisionCloudRouter.waitProvisioned: { iterations: 3 }
      updateCloudRouterName.waitUpdated: { duration: 90s }
      deprovisionCloudRouter.waitDeprovisioned: { iterations: 2 }
```

A failure outcome names the step that fails:

```yaml
    outcome: failure
    failAt: provisionCloudRouter.createRouter
    failWith: 400            # optional
```

Rules for scenarios:
- **Auth scenario.** A scenario with a stateless token workflow is repeatable. The client can call the token endpoint any number of times, at any time, and Folly answers each call. A new token is issued for each call. A failure outcome makes every token call fail, which tests client behavior when authentication fails.
- **`auth:` binding.** If a scenario has `auth: <name>`, Folly binds the workflow input `accessToken` to the tokens that the named scenario issued. A request with any other bearer token gets the 422 response. If `auth:` is absent, Folly accepts any bearer token that Prism's security check accepts. This covers a client that uses a static token.
- **One owner for each operation.** Several scenarios can be active at the same time. An operation (method and path) can belong to only one scenario. If two scenarios use the same operation, Folly refuses to start.
- **Loops.** `loops` has one entry for every polling step. Folly refuses to start if an entry is missing. There is no default, so a loop cannot run for ever by accident. An entry has one of two forms:
  - `iterations: N`: the client receives N "keep waiting" responses and then the "done" response, and Folly counts requests only.
  - `duration: <time>` (for example `90s`): the client receives "keep waiting" responses until the time has passed, and then the "done" response. The time starts at the first request to the polling step. Folly does not predict or check how many requests arrive in that time.
    - *Tradeoff.* The clock could instead start at the request that began the change (for example the create call). That start would match a real API more closely, because a real change takes time from the create call and not from the first poll. It would also need a link between the polling step and the step that began the change, and Arazzo does not state that link. A client that polls late sees a longer wait (measured from the create call) than a real API would give, so a test that depends on the total time since the create call can pass or fail for the wrong reason. We chose the simple rule for the first version. We can add a `since: <stepId>` option later.
- **Failure steps.** `failWith` is a status code that the operation documents. The default is the lowest documented 4xx code other than 401 and 403, or else the lowest 5xx code. Steps before `failAt` succeed.

### Validation behavior

Folly uses Prism for validation. Prism behaves as follows:

- **Invalid request.** Prism looks in the spec for a documented response in this order: 422 then 400 (415, 422, 400 for a wrong content type, and 401 for a security failure). It sends the first one that the operation documents, with the example body from the spec. If the operation documents none of them, Prism generates a 422 problem-details response. For `createCloudRouter` the client gets the documented 400. For `getCloudRouterByUuid` the client gets a generated 422. Prism lists the real violations in `validations.input`, and Folly logs them.
- **Invalid response.** In mock mode Prism only reports a violation in `validations.output`. It still sends the response. Folly does the same for a response that comes straight from the spec examples: it sends the response and logs a warning. Some catalog examples do not match their own schema, and the client must still get a response. Folly also validates a response that it builds itself (a scenario changes the body, see "How Folly reads an Arazzo workflow"). A violation in such a response means that the flow or the spec has an error. Folly then sends Prism's `VIOLATIONS` problem-details response (status 500) with the violations, and logs them.
- **Unknown path.** Prism returns a 404 error (`NO_PATH_MATCHED_ERROR`).
- There is no warn mode and no 418 response.

[^1]: https://en.wikipedia.org/wiki/Folly
