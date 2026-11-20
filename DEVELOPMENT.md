# Folly development

This file tracks the plan, the Prism behavior that the design relies on, and open questions. The README describes the intent of Folly and how to use it.

## Implementation plan

| Phase | Work | Done when |
|---|---|---|
| 0. Prism check (done) | Run Prism as a library on `fabricv4` and `accesstokenv1`. Record the behavior that the design relies on. | `test/prism-behavior.test.ts` passes. |
| 1. Spec store | `folly sync`, lockfile, offline start. | A cold start loads the specs without network access. |
| 2. Gateway | Router, one Prism instance per spec, Prism validation. | Any catalog endpoint returns a valid generated response. |
| 3. Scenario engine | Load the flows, build the state machine, apply the supported criteria, loops (count and time), outputs, and the `auth` binding. | `authenticate` and `cloudRouterLifecycle` run as two scenarios, and the token call can come at any time. |
| 4. Failure outcomes | `outcome: failure`, `failAt`, `failWith`. | A test fails at each step of `cloudRouterLifecycle`. |
| 5. Client test | Run the Terraform provider acceptance test for `equinix_fabric_cloud_router` against Folly. | The test passes in the success outcome, and reports the expected error in the failure outcome. |
| 6. Package | Dockerfile (InfoSec base image), CI, usage guide. | The image builds and passes the tests in CI. |

Self-test option: Redocly Respect runs an Arazzo workflow as a client. Folly can serve the same workflow, and Respect can call it.

## Prism behavior that Folly relies on

`test/prism-behavior.test.ts` checks each point. It reads `specs/fabricv4.yaml` and `specs/accesstokenv1.yaml` and skips when they are absent. `folly sync` (phase 1) will write these files. Until then, copy them from the catalog by hand. `src/prism.ts` wraps Prism for Folly.

| Topic | Behavior |
|---|---|
| Library use | `createInstance` and `getHttpOperationsFromSpec` from `@stoplight/prism-http` work on the catalog specs. `fabricv4` (2.8 MB, 274 operations) loads in about 0.5 seconds and uses about 200 MB of memory. |
| Invalid request | The first documented response in the order 422, 400, else a generated 422. See "Validation behavior". |
| Response validation | In mock mode Prism only reports (`validations.output`). Folly calls `validateOutput` on the final response. It works on a response that Folly builds by hand. Import it from `@stoplight/prism-http/dist/validator/index.js`, because the package root does not export it. |
| Status selection | `config.mock.code` selects a documented response, for example 404 for `getCloudRouterByUuid`. This supports `failWith`. |
| Security check | Prism checks that `Authorization` uses the Bearer scheme and is not empty. It accepts any token value. A missing header, an empty token, or the Basic scheme gives the documented 401. Folly does the `auth:` token binding. |
| Mock body | The example from the spec, for example `state: PROVISIONED` for a GET on a router. Folly patches `state` for the loop responses. |
| Error bodies | Static examples from the spec. An invalid `package.code` returns the documented 400 body "Package not found". The text does not describe the real violation, so a test must not rely on the message of a mocked 400. The real violations are in Folly's log. |

Provider facts: the Terraform provider has an `endpoint` argument (`EQUINIX_API_ENDPOINT`) and an `sts_endpoint` argument, so it can point at Folly.

## Open questions

- Whether Prism's `dynamic: true` mode or the `exampleKey` option is useful for bodies without examples.
- How Prism handles the specs of the other catalog APIs (only `fabricv4` and `accesstokenv1` are checked).
- Failure cases that the provider handles on purpose. Example: the delete call returns error `EQ-3040055`, and the provider ignores it. Add these as named failure scenarios later.
