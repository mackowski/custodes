terraform {
  required_version = ">= 1.9"
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare", version = "~> 5.0" }
  }
  # R2 (S3-compatible) remote state. Nothing here is secret: credentials are the R2 API token, passed only
  # via environment variables (CI secrets or scripts/with-secrets.sh). The "s3" backend is Terraform's
  # generic client for S3-compatible storage; R2 is Cloudflare, no AWS is involved.
  backend "s3" {
    bucket                      = "custodes-tfstate"
    endpoints                   = { s3 = "https://5f62912564df344533c9563904c77662.r2.cloudflarestorage.com" }
    key                         = "prod/terraform.tfstate"
    region                      = "auto"
    skip_credentials_validation = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
    use_path_style              = true
  }
}

provider "cloudflare" {}

# Custodes runs as a single environment. New agents prove themselves against test repositories
# (allow-listed in the broker policy) before their policy is widened to real ones; see ADR 0007.

module "data_stores" {
  source     = "../../modules/data-stores"
  account_id = var.account_id
}

module "secrets" {
  source     = "../../modules/secrets-store"
  account_id = var.account_id
  agents     = var.agents
}

module "ai_gateway" {
  source              = "../../modules/ai-gateway"
  account_id          = var.account_id
  gateway_id          = "custodes"
  requests_per_minute = 60
  store_id            = module.secrets.store_id
  # ADR 0028 (update 2026-12-11, #136): prompts FLAG only; responses BLOCK on S1-S5 and S8-S13,
  # FLAG on P1, S6 (specialized advice) and S7 (privacy), which fire on correct security answers.
  # BLOCK fails closed when Workers AI does not answer. Any change here needs an ADR update and
  # fails packages/core/test/ai-gateway-guardrails.test.ts until that test changes with it.
  guardrails_prompt = {
    p1 = "FLAG", s1 = "FLAG", s2 = "FLAG", s3 = "FLAG", s4 = "FLAG", s5 = "FLAG", s6 = "FLAG",
    s7 = "FLAG", s8 = "FLAG", s9 = "FLAG", s10 = "FLAG", s11 = "FLAG", s12 = "FLAG", s13 = "FLAG",
  }
  guardrails_response = {
    p1  = "FLAG", s1 = "BLOCK", s2 = "BLOCK", s3 = "BLOCK", s4 = "BLOCK", s5 = "BLOCK", s6 = "FLAG",
    s7  = "FLAG", s8 = "BLOCK", s9 = "BLOCK", s10 = "BLOCK", s11 = "BLOCK", s12 = "BLOCK",
    s13 = "BLOCK",
  }
}

module "access" {
  source               = "../../modules/access-app"
  account_id           = var.account_id
  hostname             = var.hostname
  operator_emails      = var.operator_emails
  identity_provider_id = var.access_identity_provider_id
}

module "dns" {
  source               = "../../modules/dns"
  zone_id              = var.zone_id
  domain               = var.hostname
  dmarc_report_address = var.dmarc_report_address
}

module "email" {
  source                = "../../modules/email-routing"
  account_id            = var.account_id
  destination_addresses = var.operator_emails
  zone_id               = var.zone_id
  domain                = var.hostname
  gateway_worker_name   = "custodes-gateway"
  rules_enabled         = var.email_rules_enabled
}
