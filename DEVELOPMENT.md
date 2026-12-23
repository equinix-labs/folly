# Folly development

This file tracks the plan, the Prism behavior that the design relies on, and open questions. The README describes the intent of Folly and how to use it.

## Implementation plan

| Phase | Work | Done when |
|---|---|---|
| 0. Prism check (done) | Run Prism as a library on `fabricv4` and `accesstokenv1`. Record the behavior that the design relies on. | `test/prism-behavior.test.ts` passes. |
| 1. Spec store (done) | `folly sync`, lockfile, offline start. | A cold start loads the specs without network access. |
| 2. Gateway (done) | Router, Prism validation, `folly serve`. | Any catalog endpoint returns a response from the spec examples. |
| 3. Scenario engine (removed 2026-12-22) | Load the flows, build the state machine, apply the supported criteria, loops (count and time), outputs, and the `auth` binding. | `authenticate` and `cloudRouterLifecycle` run as two scenarios, and the token call can come at any time. |
| 4. Failure outcomes (removed 2026-12-22) | `outcome: failure`, `failAt`, `failWith`. | A test fails at each step of `cloudRouterLifecycle`. |
| 5. Client test (done for one acceptance test) | Run the Terraform provider against Folly. Done: the provider functions (`client-tests/terraform-provider`: success, create fails, update fails) and the upstream acceptance test `TestAccCloudRouterCreateOnlyRequiredParameters_PFCR` with scenarios, in the success outcome and in two failure outcomes. Not done: the other Cloud Router acceptance tests (see "Terraform acceptance tests"). | The upstream Cloud Router acceptance tests pass in the success outcome. |
| 6. Resource state (done) | A per-run store of the resources that Folly created, so that responses stay consistent (see "Resource state" below). | Two creates return different ids, and a read returns the values of the create call. |
| 7. Resource state machines (done, prototype) | `resources` entries in the configuration: states that change after reads, `onCreate` values, `onUpdate`, `onDelete`, `gone`, a 404 for a create under a missing parent, and computed values (`compute`). A request that no scenario accepts goes to the store. | A resource moves through its states without an Arazzo workflow. |
| 8. Tokens, fixed responses, and faults (done, prototype) | `tokens`, `requireToken`, `fixed`. | A client gets a token without an `auth` scenario. |
| 9. Seeds and list rules (done, prototype) | `seed`, `lists`, `key`, and `path` in `match`. List and search responses are made from the store. `fixed` logs a deprecation warning. | A seeded account list passes on the real Network Edge spec. |
| 10. Scenario files (done, prototype) | A root file names a directory of scenario files. Slots, instances, `when` with references, per-slot lifecycles, scenario list rules, `faults` in slots (`on`, `status`, `when`, `skip`, `times`), and `after: { duration }` in lifecycles. The old `scenarios:` list of Arazzo flows is now `flows:` (the old key still works and logs a deprecation `warn`). | Two instances of two scenarios with different lifecycles run at the same time. |
| 11. Coverage analysis (recorder and offline analyzer done, prototype) | `folly serve --record <file>` writes one JSON line for each exchange (`src/coverage/record.ts`): operation id, resource id, scenario instance, fingerprints of tokens, and bodies with secret-like values hidden. A scenario file claims workflows with `implements`. `folly coverage --config <file> --recording <file> [--flows <path>] [--json]` (`src/coverage/analyze.ts`) reports which steps of each claimed workflow the exchanges of the claiming scenario instances covered. It matches by operation, and by path parameters that earlier step outputs set. Each exchange covers one step. It ignores status codes and order. A token exchange counts when an exchange of the instance used its token. | A report lists the covered and uncovered steps of each claimed flow. `folly coverage` reads the Arazzo files in a tolerant way: it skips unsupported features and prints a warning for each (a step with `operationPath` is skipped, so it is not in the totals). Not done: a run of the Terraform provider test with `--record`, and a CI gate on the percentage. |
| 12. Package | Dockerfile (InfoSec base image), CI, usage guide. | The image builds and passes the tests in CI. |

Direction: direct configuration (phases 7 to 10) is the only way to set up Folly. On 2026-12-22 Folly stopped replaying Arazzo flows: the `flows` key, and `scenarios` as a list of flows, are errors. The flow engine (`engine.ts`, `plan.ts`, `runner.ts`) is deleted. The Arazzo parser and the expression evaluator stay, and the flows in `flows/` stay, for the coverage analysis in phase 11. The old code is in the git history before that change. Phases 3 and 4, the sections on acceptance tests with scenarios, and the section "Runs of a flow" are history.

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
| `TestAccDataSourceFabricCloudRouter_PFCR` | Fails: `POST /fabric/v4/routers/search` returns the spec example (`My-Cloud-Router`). The test expects the router that it created (`Test_PFCR`). A seed and a list rule for the search operation can fix this (see "Resource state"). |
| `TestAccFabricCreateCloudRouter2PortConnection_PFCR` | Not tried. It needs ports and connections. |

A plain run sends 11 requests beyond the token calls: one create, five reads, one `PATCH`, two reads, one `DELETE`, and two reads.

Two behaviors came from this work:
- **A delete keeps the resource readable.** The provider waits for the state `DEPROVISIONED` after a delete, and it treats a 404 as an error. The store now sets the deleted state that the spec lists (`state` or `status` with a value such as `DEPROVISIONED`, `DELETED`, or `CANCELLED`) and keeps the resource readable. 26 of the 48 resource types have such a value. A type without one still gets a 404 after a delete.
- **Server-computed values are missing.** Anything that the real API computes and the request does not carry (the region of a metro, for example) has the value of the spec example. Options: a small reference data file (for example `metros`), or rules in the configuration that set values when a condition on the request holds.

## Runs of a flow (removed)

Folly used to replay an Arazzo workflow for one test: a `Run` kept the position in the plan and the loop counters, and a request that no run expected got a 422. This code (`runner.ts`, `engine.ts`, `plan.ts`) was removed on 2026-12-22. Read it in the git history if you need the details.

## Scenario files and instances

Implemented in `src/instances/files.ts` (parsing and loading) and `src/instances/instances.ts` (the instances at run time). Notes for the next developer:

- **Parsing.** `parseScenarioFile` reuses `parseResources`, `parseMatch`, and `parseLists` from `src/scenario/config.ts`. A slot becomes a `ResourceBehavior` named `<scenario>.<slot>`. `loadConfig` reads the files that the `scenarios` key names. `parseConfig` only records the paths, and a test attaches parsed files to `config.scenarioFiles`.
- **Choosing a slot.** `Instances.chooseCreate` runs before the store shapes a create response. For each scenario, in file order, it tries the empty slots of the active instances (the oldest first), and then the first slot of the scenario, which starts a new instance. The instance exists only after the store kept the resource (`Instances.bind`), so a failed create leaves no instance.
- **Ownership.** The store keeps the lifecycle of the slot on the resource (`Resource.behavior`). A read, a change, a delete, and a list use it before the lifecycle of the collection.
- **References.** `Instances.resolve` reads `$slot` (the id) and `$slot.a.b` (a property of the stored body). `when` values are resolved for each instance before `matchProblems` runs. A reference to an empty slot makes the rule fail for that instance.
- **Lists.** `Instances.chooseList` finds the rule and the ids. `Gateway.listResponse` then builds the response as it does for a root rule. A scenario rule comes first.
- **Time.** `advance` takes the clock. A resource keeps `since`, the time at which it entered its state. A timed move happens at `since + duration`, so a chain of timed states does not depend on the time of a read.
- **Not done:** an instance never ends (a deleted resource stays in its slot), a fault cannot test the state of a resource, and `--config` takes one root file.

## Resource state

Implemented in `src/state/store.ts`. The README describes the behavior for users. Notes for the next developer:

- **Discovery.** `discoverKinds` finds the pairs of a collection `POST` and one item path that has a `GET`, `PUT`, `PATCH`, or `DELETE`. `ResourceStore.create` asks Prism for a sample of each success response of the create operation (without request validation) and takes the first status whose body has an id property. A sample is needed because 24 of the create operations have no example in the spec. The create status matters: Fabric connections, service tokens, and ports document a 200 response that has the shape of the request (no `uuid`) and a 201 or 202 response with the created resource. The gateway answers a create with the status that has the id. With the 23 catalog specs, Folly keeps 48 types, and `folly serve` prints the number. A path with only a `POST` is not a type, for example `/ne/v1/devices/licenseFiles/{uuid}`, which uploads a license file to a device (its response has a `fileId`, and no operation reads a file). The decision is made at startup, so the behavior of a type does not change during a run.
- **Id format.** The format comes from the schema of the path parameter of the item operations (`uuid`, integer, or other). A string id that is not a UUID is generated with the same shape as the example.
- **Values of the request.** The create copies all values of the request into the response, then checks the response against the schema. If that adds a violation (for example a property that the schema forbids), Folly copies only the properties that the example has.
- **Commit.** A create, a patch, and a delete take effect only after the response passed the checks. A request that a scenario refuses does not change the store.
- **Scenarios.** In a scenario the flow decides what exists. A read of a resource that Folly does not keep gets the body from the spec example, and the flow's criteria still set the fields. The echo criteria in the Cloud Router flows are redundant with the store. They stay so that `stateful: false` still works for the provider test.
- **Deleted resources.** A delete marks the resource. If the spec lists a deleted state (see `deleteStateOf`), a read returns that state. Otherwise a read outside a scenario gets a 404. A scenario still reads it, so a flow can poll `DEPROVISIONING` and `DEPROVISIONED`. A `resources` entry with `onDelete` or `gone` replaces this default for its collection.
- **State machines.** `src/state/behavior.ts` holds the pure part (`advance`, `applyCompute`), and `src/scenario/config.ts` parses the `resources` key. The count of reads is per state: it resets when the state changes. `advance` stops after 32 moves, so a cycle of `after: { reads: 0 }` rules cannot loop for ever.
- **Rules before scenarios.** `Gateway.ruleResponse` runs first: the token check, then fixed responses. The faults of scenario slots run next (`Gateway.faultResponse`, `Instances.faultFor`), after the slot of a create is chosen. A fault counts only requests that pass its `when`. A request that is not valid for the spec gets the Prism error and not the fault. Folly has no root `faults` key: a failure belongs to a scenario.
- **Tokens.** `tokens` names the operations. At startup Folly checks that each one has `access_token` in its success response. A token that a scenario issued does not count for `requireToken`.
- **Package.** `fast-json-patch` is a CommonJS package. Import it with a default import (`import jsonPatch from 'fast-json-patch'`), because Node cannot read its named exports. The unit tests (Vitest) did not show this. Running the compiled server did.
- **Seeds and lists.** `ResourceStore.seed` writes seeds into the store (a `scope` on each resource records its parents, so that a child list returns only the children of one parent). `ResourceStore.list` selects the resources of a rule. `src/state/lists.ts` finds the list in the example body and sets `pagination.total`. `Gateway.listResponse` runs after the scenarios and before the plain Prism path. An entry with `key` and no `collection` keeps its seeds in a separate map (`seedOnly`), because discovery finds no kind for it, and the seeds are checked against the list schema only when a list is built. An entry with `item` is a kind that no `POST` creates (`itemKind`, no `createOp`): `Gateway.create` resolves it before the store starts, sets `collection` from the item path, and reuses a kind that discovery already found for the same item path. Its reads, lists, changes, and deletes use the same store code as any kind, and a read of an id that no seed has gets the 404 of the spec. The id property comes from `key`, or from the read sample (`idPropertyOf`), and Folly refuses to start when it finds none. A scenario slot needs `createOp`. Seeds are checked against the read response with the media type that the spec declares (`readProblems`), because some specs declare `application/json; charset=UTF-8`. An entry with `collection` and `key` is a collection-only kind (`collectionOnlyKind`, no `itemPath`): the configuration names it, because discovery cannot tell it from a search. It has a create and a list, and no read, change, or delete. Its seeds are not checked against a read response, because the spec has none.
- **Derived lists.** A list rule with `from` (a JSON pointer) takes its items from a property of the parent resource that the path names (`ResourceStore.derive`, `Gateway.listResponse`). `useLists` checks that the operation path has the id parameter of the entry's item path. `visibleBody` is the shared code that gives a stored resource its due state for lists and derived lists. A scenario file cannot use `from`.
- **Not done:** filters and sorting in list responses, a limit on the number of resources, and a way to start Folly with resources that already exist.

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

- Filtering and sorting: list rules select resources by `when` and `return`. Real filters are not read. A Fabric search (`POST .../search` with a `filter`) must return the resources of the store that match. The filter language is the same in the Fabric specs (`property`, `operator`, `values`, nested `and` and `or`). Folly would need to read it.
- Reference data: `compute` with `lookup` and `table` gives the values that the real API computes (the region and the name of a metro), but each configuration file must hold its own table. Should Folly read a shared data file (for example `metros`)?
- Remove `fixed` after the client tests no longer use it. `TestAccDataSourceNetworkAccount_basic` can use a seed and a list rule.
- A root list rule names ids, so a created resource is in a list only through `all`. A scenario list rule reaches created resources through references. Should a root rule be able to select resources by a property value (for example `metros` contains the path value)?
- Should an instance end, so that a long run does not keep every instance in memory? Possible rules: when every resource of the instance is gone, or after a time.
- Should a fault test the state of a resource (for example "fail the update while the router is `PROVISIONING`")?
- Should Folly accept a list of resources that exist when it starts (a file), for tests that read before they create?
- A failure outcome of a scenario fails the step every time. A fault of a slot with `skip` and `times` is temporary. Should a flow get the same option, or do flows go away?
- A failure response (a scenario outcome or a fault) is the spec example for the status code. These examples do not describe the real cause, and some operations document no useful failure status. Should a fault be able to set the failure body?
- Folly no longer replays Arazzo scenarios (removed 2026-12-22). State machines accept calls in any order, so Folly does not check the order of the calls of a client. The coverage analysis (phase 11) is the planned way to measure what a test did.
- Should an example that violates its own schema stay a warning (Prism behavior, the current choice), or should `folly serve` fail those responses? A failure would make about 11% of the catalog operations unusable until the spec is fixed. A spec audit command (`folly audit`) could list the affected operations.
- Whether Prism's `dynamic: true` mode or the `exampleKey` option is useful for bodies without examples.
- Failure cases that the provider handles on purpose. Example: the delete call returns error `EQ-3040055`, and the provider ignores it. Add these as named failure scenarios later.

## Follow-up: open source Arazzo parser

Investigate replacing `src/scenario/arazzo.ts` and `src/scenario/expressions.ts` with an open source parser. Candidates: `@jentic/arazzo-parser`, the `@swagger-api/apidom-parser-adapter-arazzo-*-1` packages, and `@swaggerexpert/arazzo-runtime-expression` for the expressions. Check that the package is available from the registry that your organization allows. Compare: Arazzo version coverage (1.0.x and 1.1), the dependency count, and how hard it is to walk the ApiDOM tree for steps, outputs, and path parameters.
