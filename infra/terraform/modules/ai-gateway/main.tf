terraform {
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare", version = "~> 5.0" }
  }
}

# Authenticated gateway: Workers must present cf-aig-authorization. Provider keys (BYOK) live in
# the Secrets Store (store_id). Guardrails are owned here (ADR 0028): a gateway update that omits
# them deletes them, so never change them in the dashboard. DLP and spend limits are not configured.
resource "cloudflare_ai_gateway" "this" {
  account_id                 = var.account_id
  id                         = var.gateway_id
  authentication             = true
  collect_logs               = true
  log_management             = 10000
  log_management_strategy    = "DELETE_OLDEST"
  cache_ttl                  = 0
  cache_invalidate_on_update = true
  rate_limiting_interval     = 60
  rate_limiting_limit        = var.requests_per_minute
  rate_limiting_technique    = "sliding"
  # Pinned explicitly so the provider does not report drift on server-side defaults.
  log_classification = false
  logpush            = false
  # Zero Data Retention would disable the request logs we rely on for auditing prompts.
  zdr = false
  # Secrets Store holding the BYOK provider keys; unsetting it breaks stored-key authentication.
  store_id = var.store_id
  # Llama Guard 3 (s1..s13) and Prompt Guard 2 (p1, prompts only) on every request through the
  # gateway. FLAG marks the request in the gateway logs and fails open; BLOCK fails closed with
  # error 2016 (prompt) or 2017 (response).
  guardrails = {
    prompt   = var.guardrails_prompt
    response = var.guardrails_response
  }
}
