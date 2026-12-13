terraform {
  required_version = ">= 1.6"

  # Remote state: one bucket for both stacks, one folder (prefix) per cloud.
  backend "gcs" {
    bucket = "ceren-term-project-tfstate"
    prefix = "gcp"
  }

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}
