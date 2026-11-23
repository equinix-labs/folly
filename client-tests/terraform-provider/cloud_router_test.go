// Runs the code of the Equinix Terraform provider against Folly.
//
// The test configures the real provider (it gets its token with the client_credentials grant) and
// calls the create, update, and delete functions of the equinix_fabric_cloud_router resource.
// Each test needs Folly with the scenarios of one configuration file in this directory:
// folly.yaml (success), folly.create-fails.yaml, and folly.update-fails.yaml.
// Run the tests with `npm run test:terraform-provider` from the root of the repository.
// The script starts Folly for each file, and it sets FOLLY_URL and FOLLY_CASE.
package clienttests

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/equinix/terraform-provider-equinix/equinix"
	"github.com/hashicorp/terraform-plugin-sdk/v2/diag"
	"github.com/hashicorp/terraform-plugin-sdk/v2/helper/schema"
	"github.com/hashicorp/terraform-plugin-sdk/v2/terraform"
)

func mustSucceed(t *testing.T, step string, diags diag.Diagnostics) {
	t.Helper()
	if diags.HasError() {
		t.Fatalf("%s failed: %v", step, diags)
	}
}

func cloudRouterConfig(name string) map[string]any {
	return map[string]any{
		"type":     "XF_ROUTER",
		"name":     name,
		"location": []any{map[string]any{"metro_code": "AM"}},
		"package":  []any{map[string]any{"code": "LAB"}},
		"notifications": []any{map[string]any{
			"type":   "ALL",
			"emails": []any{"test@example.com"},
		}},
		"project": []any{map[string]any{"project_id": "44f4c4f8-2f39-494e-838c-d8e640591be5"}},
		"account": []any{map[string]any{"account_number": 201257}},
	}
}

// cloudRouterResource configures the provider for the Folly case that the script started.
// The test is skipped when the script started another case.
func cloudRouterResource(t *testing.T, follyCase string) (*schema.Resource, any) {
	t.Helper()
	endpoint := os.Getenv("FOLLY_URL")
	if endpoint == "" {
		t.Skip("FOLLY_URL is not set. Run `npm run test:terraform-provider` from the root of the repository.")
	}
	if got := os.Getenv("FOLLY_CASE"); got != follyCase {
		t.Skipf("this test needs the Folly case %q, and the case is %q", follyCase, got)
	}
	provider := equinix.Provider()
	mustSucceed(t, "configure the provider", provider.Configure(context.Background(), terraform.NewResourceConfigRaw(map[string]any{
		"endpoint":      endpoint,
		"client_id":     "folly-client",
		"client_secret": "folly-secret",
	})))
	return provider.ResourcesMap["equinix_fabric_cloud_router"], provider.Meta()
}

func TestCloudRouterLifecycle(t *testing.T) {
	ctx := context.Background()
	resource, meta := cloudRouterResource(t, "success")

	// terraform apply: create
	d := schema.TestResourceDataRaw(t, resource.Schema, cloudRouterConfig("test-router"))
	mustSucceed(t, "create", resource.CreateContext(ctx, d, meta))
	id := d.Id()
	if id == "" {
		t.Fatal("create did not set the id")
	}
	if got := d.Get("state"); got != "PROVISIONED" {
		t.Errorf("state after create = %v, want PROVISIONED", got)
	}
	if got := d.Get("name"); got != "test-router" {
		t.Errorf("name after create = %v, want test-router", got)
	}

	// terraform apply with a new name: update
	d2 := schema.TestResourceDataRaw(t, resource.Schema, cloudRouterConfig("test-router-renamed"))
	d2.SetId(id)
	mustSucceed(t, "update", resource.UpdateContext(ctx, d2, meta))
	if got := d2.Get("name"); got != "test-router-renamed" {
		t.Errorf("name after update = %v, want test-router-renamed", got)
	}
	if got := d2.Get("state"); got != "PROVISIONED" {
		t.Errorf("state after update = %v, want PROVISIONED", got)
	}

	// terraform destroy
	mustSucceed(t, "delete", resource.DeleteContext(ctx, d2, meta))
}

func TestCloudRouterCreateFails(t *testing.T) {
	ctx := context.Background()
	resource, meta := cloudRouterResource(t, "create-fails")

	d := schema.TestResourceDataRaw(t, resource.Schema, cloudRouterConfig("test-router"))
	diags := resource.CreateContext(ctx, d, meta)
	if !diags.HasError() {
		t.Fatal("create succeeded, and Folly should have failed it")
	}
	// The error code comes from the 400 example of the Fabric spec.
	if got := fmt.Sprint(diags); !strings.Contains(got, "EQ-3040028") {
		t.Errorf("the error does not have the code of the Fabric 400 example: %v", got)
	}
	if d.Id() != "" {
		t.Errorf("the failed create set the id %q", d.Id())
	}
}

func TestCloudRouterUpdateFails(t *testing.T) {
	ctx := context.Background()
	resource, meta := cloudRouterResource(t, "update-fails")

	d := schema.TestResourceDataRaw(t, resource.Schema, cloudRouterConfig("test-router"))
	mustSucceed(t, "create", resource.CreateContext(ctx, d, meta))

	d2 := schema.TestResourceDataRaw(t, resource.Schema, cloudRouterConfig("test-router-renamed"))
	d2.SetId(d.Id())
	diags := resource.UpdateContext(ctx, d2, meta)
	if !diags.HasError() {
		t.Fatal("update succeeded, and Folly should have failed the patch")
	}
	// The error code comes from the 400 example of the patch operation in the Fabric spec.
	if got := fmt.Sprint(diags); !strings.Contains(got, "property update request error") || !strings.Contains(got, "EQ-3040054") {
		t.Errorf("unexpected error from the failed update: %v", got)
	}
}
