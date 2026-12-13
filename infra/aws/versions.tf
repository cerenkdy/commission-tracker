terraform {
  required_version = ">= 1.6"

  # Remote state: one bucket for both stacks, one folder (prefix) per cloud.
  backend "gcs" {
    bucket = "ceren-term-project-tfstate"
    prefix = "aws"
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.81"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.5"
    }
    archive = {
      source  = "hashicorp/archive"
      version = ">= 2.4"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      project = "commission-tracker"
    }
  }
}
