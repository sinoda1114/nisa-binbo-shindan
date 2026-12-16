import type { ExternalAccountClientOptions, ExternalAccountSupplierContext } from "google-auth-library";
import { vi } from "vitest";

export const VERTEX_TEST_ENV = {
  GCP_PROJECT_ID: "test-project",
  GCP_PROJECT_NUMBER: "123456789012",
  GCP_SERVICE_ACCOUNT_EMAIL: "consult@test-project.iam.gserviceaccount.com",
  GCP_WORKLOAD_IDENTITY_POOL_ID: "vercel",
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: "vercel",
  GCP_VERTEX_LOCATION: "global",
} as const;

export const TEST_OIDC_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl";
export const TEST_ACCESS_TOKEN = "ya29.test-service-account-token";
export const VERTEX_URL =
  "https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google/models/gemini-3.5-flash:generateContent";

type TokenExchange = (subjectToken: string, options: ExternalAccountClientOptions) => Promise<string>;

export const tokenExchange = vi.fn<TokenExchange>();

/** Stands in for Google STS + service account impersonation; the default grants TEST_ACCESS_TOKEN. */
export function stubTokenExchange(impl: TokenExchange = async () => TEST_ACCESS_TOKEN) {
  tokenExchange.mockReset();
  tokenExchange.mockImplementation(impl);
  return tokenExchange;
}

/** Replacement for ExternalAccountClient.fromJSON: pulls the subject token from the configured supplier, as the real client does. */
export function fakeExternalAccountClient(options: ExternalAccountClientOptions) {
  return {
    getAccessToken: async () => {
      const supplier = "subject_token_supplier" in options ? options.subject_token_supplier : undefined;
      if (!supplier) {
        throw new Error("no subject token supplier");
      }
      const context = {
        audience: options.audience,
        subjectTokenType: options.subject_token_type,
      } as ExternalAccountSupplierContext;
      const subjectToken = await supplier.getSubjectToken(context);
      return { token: await tokenExchange(subjectToken, options) };
    },
  };
}

/** Global fetch for every test: a request that reaches it was headed for a real host. */
export const realNetwork = vi.fn<typeof fetch>(async (input) => {
  throw new Error(`test tried to reach the network: ${new URL(String(input)).origin}`);
});
