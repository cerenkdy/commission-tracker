# None of these values are secret, so the defaults live in the repository.

variable "project_id" {
  description = "Google Cloud project ID"
  type        = string
  default     = "ceren-term-project"
}

variable "region" {
  description = "Google Cloud region for Cloud Run and Artifact Registry"
  type        = string
  default     = "europe-west1"
}

variable "firestore_location" {
  description = "Firestore location (eur3 = Europe multi-region)"
  type        = string
  default     = "eur3"
}

variable "state_bucket" {
  description = "Bucket that holds the Terraform state of both stacks"
  type        = string
  default     = "ceren-term-project-tfstate"
}

variable "service_name" {
  description = "Cloud Run service name (part of the public address)"
  type        = string
  default     = "commissions"
}

variable "aws_region" {
  description = "AWS region of the artwork bucket"
  type        = string
  default     = "eu-north-1"
}

variable "github_repo" {
  description = "GitHub repository allowed to deploy, as owner/name"
  type        = string
  default     = "cerenkdy/commission-tracker"
}

# The three values below are set in app_config.auto.tfvars.

variable "entra_tenant_id" {
  description = "Microsoft Entra directory (tenant) ID"
  type        = string
  default     = ""
}

variable "entra_client_id" {
  description = "Microsoft Entra application (client) ID"
  type        = string
  default     = ""
}

variable "ga_measurement_id" {
  description = "Google Analytics 4 measurement ID (G-XXXXXXXXXX)"
  type        = string
  default     = ""
}
