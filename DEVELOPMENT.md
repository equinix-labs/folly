# Folly development

This file tracks the plan, the Prism behavior that the design relies on, and open questions. The README describes the intent of Folly and how to use it.

## Implementation plan

| Phase | Work | Done when |
|---|---|---|
| 0. Prism check (done) | Run Prism as a library on `fabricv4` and `accesstokenv1`. Record the behavior that the design relies on. | `test/prism-behavior.test.ts` passes. |
| 1. Spec store (done) | `folly sync`, lockfile, offline start. | A cold start loads the specs without network access. |
| 2. Gateway (done) | Router, Prism validation, `folly serve`. | Any catalog endpoint returns a response from the spec examples. |
| 3. Scenario engine (done) | Load the flows, build the state machine, apply the supported criteria, loops (count and time), outputs, and the `auth` binding. | `authenticate` and `cloudRouterLifecycle` run as two scenarios, and the token call can come at any time. |
| 4. Failure outcomes (done) | `outcome: failure`, `failAt`, `failWith`. | A test fails at each step of `cloudRouterLifecycle`. |
| 5. Client test | Run the Terraform provider acceptance test for `equinix_fabric_cloud_router` against Folly. | The test passes in the success outcome, and reports the expected error in the failure outcome. |
| 6. Package | Dockerfile (InfoSec base image), CI, usage guide. | The image builds and passes the tests in CI. |

Self-test option: Redocly Respect runs an Arazzo workflow as a client. Folly can serve the same workflow, and Respect can call it.

## Prism behavior that Folly relies on

`test/prism-behavior.test.ts` checks each point. It reads `specs/fabricv4.yaml` and `specs/accesstokenv1.yaml` and skips when they are absent. `npm run folly -- sync --only fabricv4,accesstokenv1` writes these files. `src/prism.ts` wraps Prism for Folly.

| Topic | Behavior |
|---|---|
| Library use | `createInstance` and `getHttpOperationsFromSpec` from `@stoplight/prism-http` work on the catalog specs. `fabricv4` (2.8 MB, 274 operations) loads in about 0.5 seconds and uses about 200 MB of memory. All 23 OpenAPI 3.x specs of the catalog load (`test/catalog-specs.test.ts`). |
| Invalid request | The first documented response in the order 422, 400, else a generated 422. See "Validation behavior". |
| Response validation | In mock mode Prism only reports (`validations.output`). Folly calls `validateOutput` on the final response. It works on a response that Folly builds by hand. Import it from `@stoplight/prism-http/dist/validator/index.js`, because the package root does not export it. |
| Status selection | `config.mock.code` selects a documented response, for example 404 for `getCloudRouterByUuid`. This supports `failWith`. |
| Security check | Prism checks that `Authorization` uses the Bearer scheme and is not empty. It accepts any token value. A missing header, an empty token, or the Basic scheme gives the documented 401. Folly does the `auth:` token binding. |
| Spec quality | 55 of the 499 operations in the 23 catalog specs have an example that does not match the response schema of the spec (35 in `fabricv4`, for example a `pagination.next` that is not a string). Folly sends these responses and logs a warning, as Prism does. |
| Violation paths | Prism writes the name of a path parameter in lower case in a violation (`petid` for `petId`). |
| Mock body | The example from the spec, for example `state: PROVISIONED` for a GET on a router. Folly patches `state` for the loop responses. |
| Error bodies | Static examples from the spec. An invalid `package.code` returns the documented 400 body "Package not found". The text does not describe the real violation, so a test must not rely on the message of a mocked 400. The real violations are in Folly's log. |

Provider facts: the Terraform provider has an `endpoint` argument (`EQUINIX_API_ENDPOINT`) and an `sts_endpoint` argument, so it can point at Folly.

## Open questions

- A failure outcome fails the step every time. A client that retries after a 5xx never succeeds. Should a failure be temporary (for example `failTimes: 2`, then the step succeeds)?
- A failure response is the spec example for the status code. These examples do not describe the real cause, and some operations document no useful failure status. Should a scenario be able to set the failure body?
- A scenario is strict: a request that is not the next expected step gets a 422. A real client can add requests that the flow does not list, for example a refresh read before an update. Does Folly need a tolerant mode for extra read requests (GET) that do not change the scenario?
- Two clients that run the same workflow at the same time need separate scenario state (sessions). The first version has one state for each scenario.
- Should an example that violates its own schema stay a warning (Prism behavior, the current choice), or should `folly serve` fail those responses? A failure would make about 11% of the catalog operations unusable until the spec is fixed. A spec audit command (`folly audit`) could list the affected operations.
- Whether Prism's `dynamic: true` mode or the `exampleKey` option is useful for bodies without examples.
- Failure cases that the provider handles on purpose. Example: the delete call returns error `EQ-3040055`, and the provider ignores it. Add these as named failure scenarios later.
