variable "account_id" { type = string }
variable "gateway_id" {
  type        = string
  description = "referenced as AI_GATEWAY_ID by the agents Worker"
}
variable "requests_per_minute" {
  type    = number
  default = 60
}
variable "store_id" {
  type        = string
  description = "Secrets Store that holds the BYOK provider keys"
}

# Guardrails action per category (ADR 0028). Keys are the provider 5.30 attribute names: p1 is
# prompt injection (Prompt Guard 2), s1..s14 are Llama Guard 3 hazard categories (s14: code
# interpreter abuse). p1 on responses is set to measure whether Cloudflare evaluates it (#136).
# A key left out means "ignore".
variable "guardrails_prompt" {
  type        = map(string)
  description = "Guardrails action on prompts, category => FLAG or BLOCK"
  validation {
    condition = alltrue([for k, v in var.guardrails_prompt :
      contains(concat(["p1"], [for i in range(1, 15) : "s${i}"]), k) && contains(["FLAG", "BLOCK"], v)
    ])
    error_message = "Keys must be p1 or s1..s14; values FLAG or BLOCK."
  }
}
variable "guardrails_response" {
  type        = map(string)
  description = "Guardrails action on responses, category => FLAG or BLOCK"
  validation {
    condition = alltrue([for k, v in var.guardrails_response :
      contains(concat(["p1"], [for i in range(1, 15) : "s${i}"]), k) && contains(["FLAG", "BLOCK"], v)
    ])
    error_message = "Keys must be p1 or s1..s14; values FLAG or BLOCK."
  }
}
