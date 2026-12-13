# None of these values are secret, so the defaults live in the repository.

variable "aws_region" {
  description = "AWS region of the project"
  type        = string
  default     = "eu-north-1"
}

variable "bucket_name" {
  description = "Private S3 bucket for artwork files (must be globally unique)"
  type        = string
  default     = "commission-tracker-artwork-775999088755"
}

variable "api_url" {
  description = "Address of the API on Cloud Run: https://SERVICE-PROJECT_NUMBER.REGION.run.app"
  type        = string
  default     = "https://commissions-1025267762680.europe-west1.run.app"
}

variable "github_repo" {
  description = "GitHub repository allowed to deploy, as owner/name"
  type        = string
  default     = "cerenkdy/commission-tracker"
}
