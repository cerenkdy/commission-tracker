data "google_project" "current" {
  project_id = var.project_id
}

# Outputs of the AWS stack (bucket name, the API's AWS key, the shared secret).
data "terraform_remote_state" "aws" {
  backend = "gcs"

  config = {
    bucket = var.state_bucket
    prefix = "aws"
  }
}

locals {
  apis = [
    "run.googleapis.com",
    "artifactregistry.googleapis.com",
    "firestore.googleapis.com",
    "secretmanager.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "sts.googleapis.com",
    "cloudresourcemanager.googleapis.com",
  ]

  # Secret name in Google Secret Manager => environment variable of the API.
  secret_env = {
    "aws-access-key-id"     = "AWS_ACCESS_KEY_ID"
    "aws-secret-access-key" = "AWS_SECRET_ACCESS_KEY"
    "internal-secret"       = "INTERNAL_SECRET"
  }

  secret_values = {
    "aws-access-key-id"     = data.terraform_remote_state.aws.outputs.api_access_key_id
    "aws-secret-access-key" = data.terraform_remote_state.aws.outputs.api_secret_access_key
    "internal-secret"       = data.terraform_remote_state.aws.outputs.internal_secret
  }

  # Plain (non-secret) settings of the API. Empty values are left out.
  plain_env = {
    for name, value in {
      TENANT_ID  = var.entra_tenant_id
      CLIENT_ID  = var.entra_client_id
      GA_ID      = var.ga_measurement_id
      S3_BUCKET  = data.terraform_remote_state.aws.outputs.bucket_name
      AWS_REGION = var.aws_region
    } : name => value if value != ""
  }

  # Roles for the GitHub Actions deploy identity.
  deploy_roles = [
    "roles/editor",
    "roles/run.admin",
    "roles/artifactregistry.admin",
    "roles/datastore.owner",
    "roles/secretmanager.admin",
    "roles/storage.admin",
    "roles/iam.serviceAccountAdmin",
    "roles/iam.serviceAccountUser",
    "roles/iam.workloadIdentityPoolAdmin",
    "roles/resourcemanager.projectIamAdmin",
    "roles/serviceusage.serviceUsageAdmin",
  ]
}


# APIs


resource "google_project_service" "apis" {
  for_each = toset(local.apis)

  service            = each.value
  disable_on_destroy = false
}


# Container registry for the app image


resource "google_artifact_registry_repository" "app" {
  location      = var.region
  repository_id = "commission-tracker"
  format        = "DOCKER"
  description   = "Images of the commission tracker app"

  depends_on = [google_project_service.apis]
}


# Database: Firestore (free tier)


resource "google_firestore_database" "default" {
  name                    = "(default)"
  location_id             = var.firestore_location
  type                    = "FIRESTORE_NATIVE"
  delete_protection_state = "DELETE_PROTECTION_DISABLED"
  deletion_policy         = "DELETE"

  depends_on = [google_project_service.apis]
}


# Secrets: Google Secret Manager

resource "google_secret_manager_secret" "app" {
  for_each = local.secret_env

  secret_id = each.key

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "app" {
  for_each = local.secret_env

  secret      = google_secret_manager_secret.app[each.key].id
  secret_data = local.secret_values[each.key]
}

# Backend + web interface: Cloud Run (scales to zero)

resource "google_service_account" "run" {
  account_id   = "commissions-run"
  display_name = "Commission tracker API (Cloud Run)"

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "run_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.run.email}"
}

resource "google_secret_manager_secret_iam_member" "run" {
  for_each = local.secret_env

  secret_id = google_secret_manager_secret.app[each.key].id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.run.email}"
}

resource "google_cloud_run_v2_service" "app" {
  name                = var.service_name
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false

  template {
    service_account = google_service_account.run.email

    scaling {
      min_instance_count = 0
      max_instance_count = 2
    }

    containers {
      # Placeholder for the very first apply. The pipeline deploys the real
      # image afterwards, and Terraform leaves the image alone (see lifecycle).
      image = "us-docker.pkg.dev/cloudrun/container/hello"

      ports {
        container_port = 8080
      }

      resources {
        cpu_idle = true # pay only while a request is being handled

        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }

      dynamic "env" {
        for_each = local.plain_env
        content {
          name  = env.key
          value = env.value
        }
      }

      # Secrets come from Secret Manager, never from plain settings.
      dynamic "env" {
        for_each = local.secret_env
        content {
          name = env.value
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.app[env.key].secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [
      template[0].containers[0].image,
      client,
      client_version,
    ]
  }

  depends_on = [
    google_project_service.apis,
    google_secret_manager_secret_version.app,
    google_secret_manager_secret_iam_member.run,
  ]
}

# The app checks the Entra ID token itself, so the service is publicly reachable.
resource "google_cloud_run_v2_service_iam_member" "public" {
  name     = google_cloud_run_v2_service.app.name
  location = google_cloud_run_v2_service.app.location
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# CI/CD: GitHub Actions logs in through OIDC (Workload Identity Federation)

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "github"
  display_name              = "GitHub Actions"

  depends_on = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub"

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
  }

  # Only tokens from this one repository are accepted.
  attribute_condition = "assertion.repository == \"${var.github_repo}\""

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account" "deploy" {
  account_id   = "github-deploy"
  display_name = "GitHub Actions deploy"

  depends_on = [google_project_service.apis]
}

resource "google_service_account_iam_member" "deploy_from_github" {
  service_account_id = google_service_account.deploy.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${var.github_repo}"
}

# Broad on purpose: Terraform in the pipeline manages everything above.
# Listed in the README under "what I would improve".
resource "google_project_iam_member" "deploy" {
  for_each = toset(local.deploy_roles)

  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.deploy.email}"
}
