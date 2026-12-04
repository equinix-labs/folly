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
| 5. Client test (done for one acceptance test) | Run the Terraform provider against Folly. Done: the provider functions (`client-tests/terraform-provider`: success, create fails, update fails) and the upstream acceptance test `TestAccCloudRouterCreateOnlyRequiredParameters_PFCR` with scenarios, in the success outcome and in two failure outcomes. Not done: the other Cloud Router acceptance tests (see "Terraform acceptance tests"). | The upstream Cloud Router acceptance tests pass in the success outcome. |
| 6. Resource state (done) | A per-run store of the resources that Folly created, so that responses stay consistent (see "Resource state" below). | Two creates return different ids, and a read returns the values of the create call. |
| 7. Package | Dockerfile (InfoSec base image), CI, usage guide. | The image builds and passes the tests in CI. |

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

## Terraform acceptance tests

`npm run test:terraform-acceptance` runs upstream acceptance tests against Folly the way the provider's CI does (the provider's `fabric_acctest.yml`): `TF_ACC=1`, `go test -run <tests>`, `EQUINIX_API_ENDPOINT`, `EQUINIX_API_CLIENTID`, and `EQUINIX_API_CLIENTSECRET`. The CI installs the Terraform CLI with `hashicorp/setup-terraform`. Locally, the test framework (`terraform-plugin-testing` v1.13.3) downloads it, but the `hc-install` that the provider pins (v0.9.2) has an expired signing key: `unable to verify checksums signature: openpgp: key expired`. The runner therefore runs `go get github.com/hashicorp/hc-install@v0.10.0` in its own clone (`provider-acceptance-src`, see `HC_INSTALL_REF`). The clone is in `.gitignore`.

**With scenarios** (`acceptance-cases.json`, provider v5.4.0, `TestAccCloudRouterCreateOnlyRequiredParameters_PFCR`):

| Case | Config | Result |
|---|---|---|
| success | `acceptance.yaml`: the token scenario, and the flow `terraformAcceptanceCycle` with `provisionCloudRouter.waitProvisioned` 2 iterations, `updateCloudRouterName.waitUpdated` 25 seconds, and `deprovisionCloudRouter.waitDeprovisioned` 1 iteration | Passes (about 250 seconds). 32 scenario answers: 11 token calls, 3 "keep waiting" answers, and the steps in the flow order. Folly also checked that the provider sent the values of the test (`fcr_acctest_PFCR`, `SV`, `STANDARD`, the two emails, the project and account). |
| create-fails | `failAt: provisionCloudRouter.createRouter` | The test fails with `EQ-3040028` (the 400 example of the create operation). |
| update-fails | `failAt: updateCloudRouterName.patchName` | The test fails with `EQ-3040054` (the 400 example of the patch operation). |

The flow `terraformAcceptanceCycle` lists the requests in the order that the provider and `terraform-plugin-testing` v1.13.3 send them: create, wait (loop), read, a refresh, a refresh before the update, wait for ready, patch, wait for the update (loop), a refresh, delete, wait (loop), and the `CheckDestroy` read. The flow is strict, so the number of refreshes belongs to the framework version. A different version can send another number of reads, and Folly then answers 422 for the first read that the flow does not list (the message names it). A tolerant mode for extra reads would remove this coupling (see the open questions).

**With a plain Folly** (the resource store, no scenarios; run by hand before the scenario run):

| Test | Result |
|---|---|
| `TestAccCloudRouterCreateOnlyRequiredParameters_PFCR` | Passes (about 150 seconds). |
| `TestAccCloudRouterCreateMixedParameters_PFCR` | Fails: `location.0.region` is empty. The test expects `AMER` and `Silicon Valley` for metro `SV`. The request has only the metro code, and the real API adds the region and the metro name from its own data. Folly has no reference data. |
| `TestAccDataSourceFabricCloudRouter_PFCR` | Fails: `POST /fabric/v4/routers/search` returns the spec example (`My-Cloud-Router`). The test expects the router that it created (`Test_PFCR`). Search responses are not made from the store yet. |
| `TestAccFabricCreateCloudRouter2PortConnection_PFCR` | Not tried. It needs ports and connections. |

A plain run sends 11 requests beyond the token calls: one create, five reads, one `PATCH`, two reads, one `DELETE`, and two reads.

Two behaviors came from this work:
- **A delete keeps the resource readable.** The provider waits for the state `DEPROVISIONED` after a delete, and it treats a 404 as an error. The store now sets the deleted state that the spec lists (`state` or `status` with a value such as `DEPROVISIONED`, `DELETED`, or `CANCELLED`) and keeps the resource readable. 26 of the 48 resource types have such a value. A type without one still gets a 404 after a delete.
- **Server-computed values are missing.** Anything that the real API computes and the request does not carry (the region of a metro, for example) has the value of the spec example. Options: a small reference data file (for example `metros`), or rules in the configuration that set values when a condition on the request holds.

## Runs of a scenario

Implemented in `src/scenario/runner.ts` (`Scenario`, `Run`) and `src/scenario/engine.ts` (`route`). A `Scenario` is a template with static analysis (loops, failure, token step). A `Run` holds the state of one execution: the plan, the position, and the loop counters. Routing of a request:

1. A run that expects the request gets it (`Scenario.accepts`: the operation of the current step, and no mismatch with the values that the flow knows, which include the ids from earlier steps).
2. A request that is the first step of a workflow starts a run of the scenario that satisfies `match` (the first one in the configuration order).
3. A read that no run expects goes to the store, in a scenario with `tolerantReads`.
4. Anything else gets a 422. With one active run Folly gives the message of that run. Otherwise it lists what each run expects.

A run is kept after the first request that moves it on, and removed when it finishes. A request that does not move a new run on (an invalid request, a failure outcome at the first step) leaves no run, so a failing create fails each time.

A scenario is checked at startup: a step after the first must have a path parameter that is not a literal, because the id in the path is what ties a request to its run. A scenario with more than one run per resource type is the case that `match` is for. There is no limit on the number of runs.

## Resource state

Implemented in `src/state/store.ts`. The README describes the behavior for users. Notes for the next developer:

- **Discovery.** `discoverKinds` finds the pairs of a collection `POST` and one item path that has a `GET`, `PUT`, `PATCH`, or `DELETE`. `ResourceStore.create` asks Prism for a sample of each success response of the create operation (without request validation) and takes the first status whose body has an id property. A sample is needed because 24 of the create operations have no example in the spec. The create status matters: Fabric connections, service tokens, and ports document a 200 response that has the shape of the request (no `uuid`) and a 201 or 202 response with the created resource. The gateway answers a create with the status that has the id. With the 23 catalog specs, Folly keeps 48 types, and `folly serve` prints the number. A path with only a `POST` is not a type, for example `/ne/v1/devices/licenseFiles/{uuid}`, which uploads a license file to a device (its response has a `fileId`, and no operation reads a file). The decision is made at startup, so the behavior of a type does not change during a run.
- **Id format.** The format comes from the schema of the path parameter of the item operations (`uuid`, integer, or other). A string id that is not a UUID is generated with the same shape as the example.
- **Values of the request.** The create copies all values of the request into the response, then checks the response against the schema. If that adds a violation (for example a property that the schema forbids), Folly copies only the properties that the example has.
- **Commit.** A create, a patch, and a delete take effect only after the response passed the checks. A request that a scenario refuses does not change the store.
- **Scenarios.** In a scenario the flow decides what exists. A read of a resource that Folly does not keep gets the body from the spec example, and the flow's criteria still set the fields. The echo criteria in the Cloud Router flows are redundant with the store. They stay so that `stateful: false` still works for the provider test.
- **Deleted resources.** A delete marks the resource. A read outside a scenario gets a 404. A scenario still reads it, so a flow can poll `DEPROVISIONING` and `DEPROVISIONED`.
- **Package.** `fast-json-patch` is a CommonJS package. Import it with a default import (`import jsonPatch from 'fast-json-patch'`), because Node cannot read its named exports. The unit tests (Vitest) did not show this. Running the compiled server did.
- **Not done:** list and search responses (they return the spec example and do not contain the created resources), a limit on the number of resources, and a way to start Folly with resources that already exist.

## Tests of the Terraform provider in its own CI

The provider repository can run acceptance tests against Folly (see the patch in the handoff notes of this change). Folly features that this needed: `tolerantReads` and state memory (a scenario's `state` stays on the stored resource), the health endpoint, a `Location` header on creates, a read-based resource representation (the stored resource starts from the read example, not from the create response), and a delete state that is found through `allOf`.

Provider tests that run against Folly with scenarios (provider `main`, plugin-testing v1.16.0): `TestAccCloudRouterCreateOnlyRequiredParameters_PFCR`, `TestAccFabricNetworkCreateOnlyRequiredParameters_PFCR`, `TestAccFabricRouteFilterPolicy_PFCR`, and `TestAccDataSourceNetworkAccount_basic`. What stopped other tests:

| Test | Reason |
|---|---|
| `TestAccNetworkSSHKey` | The Network Edge spec has no `GET` or `DELETE` on `/ne/v1/publicKeys/{uuid}`, and the provider calls both. |
| `TestAccNetworkACLTemplate` | The apply works (create with `Location`, read, delete). The test's own check helper fails with `context canceled` before any API call. The CI of the provider does not run this test (no group suffix). |
| `TestAccDataSourceNetworkDevicePlatform_basic`, `TestAccDataSourceNetworkDeviceSoftware_versionRegex` | The provider sends a `devicetypecode` that the spec enum does not list. Folly returns the documented 400. |
| `TestAccDataSourceNetworkDeviceType_basic` | The spec example has `deviceManagementTypes` as an array, and the Go client expects an object. |
| `TestAccDataSourceNetworkAccount_basic` | Passes with a flow that writes the shape that the client reads (`accounts`, not the `data` of the spec). |
| `TestAccFabricMetroDataSource_PFCR` | The test expects metro `ME`, and the spec example has `AM`. Needs values from the configuration. |
| `TestAccFabricStream_PFCR` | The spec example has no `changeLog.createdBy`. A flow can set it. |
| `TestAccFabricStreamAlertRule_PFCR` | A test helper looks for a free VLAN and gets a 404. |
| `TestAccFabricIpBlockCreate_PFCR`, `TestAccFabricAsnPrivateCreate_PFCR`, `TestAccFabricInternetAccessServiceCreate_PFCR` | The tests skip without `TF_ACC_FABRIC_EIA_TEST_DATA`. |
| `TestAccFabricRouteFilterRule_PFCR`, `TestAccFabricRouteAggregation_PFCR` | Not tried with a flow. They failed in a plain run because the spec example state is `PROVISIONING`. |

## Open questions

- Search responses: a Fabric search (`POST .../search` with a `filter`) must return the resources of the store that match. The filter language is the same in the Fabric specs (`property`, `operator`, `values`, nested `and` and `or`). Folly would need to read it.
- Reference data: how does Folly get the values that the real API computes (the region and the name of a metro)? A data file in the configuration, or rules?
- Should a search or list response contain the resources of the store? The filters and the paging of the real API would need support.
- Should Folly accept a list of resources that exist when it starts (a file), for tests that read before they create?
- A failure outcome fails the step every time. A client that retries after a 5xx never succeeds. Should a failure be temporary (for example `failTimes: 2`, then the step succeeds)?
- A failure response is the spec example for the status code. These examples do not describe the real cause, and some operations document no useful failure status. Should a scenario be able to set the failure body?
- A scenario is strict: a request that is not the next expected step gets a 422. A real client can add requests that the flow does not list, for example a refresh read before an update. Does Folly need a tolerant mode for extra read requests (GET) that do not change the scenario?
- Should an example that violates its own schema stay a warning (Prism behavior, the current choice), or should `folly serve` fail those responses? A failure would make about 11% of the catalog operations unusable until the spec is fixed. A spec audit command (`folly audit`) could list the affected operations.
- Whether Prism's `dynamic: true` mode or the `exampleKey` option is useful for bodies without examples.
- Failure cases that the provider handles on purpose. Example: the delete call returns error `EQ-3040055`, and the provider ignores it. Add these as named failure scenarios later.
