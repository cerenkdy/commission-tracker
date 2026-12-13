output "service_url" {
  description = "Public address of the app"
  value       = "https://${var.service_name}-${data.google_project.current.number}.${var.region}.run.app"
}

output "service_uri" {
  description = "Address reported by Cloud Run"
  value       = google_cloud_run_v2_service.app.uri
}

output "image_repository" {
  description = "Where the pipeline pushes the app image"
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.app.repository_id}"
}

output "workload_identity_provider" {
  description = "Value for google-github-actions/auth"
  value       = google_iam_workload_identity_pool_provider.github.name
}

output "deploy_service_account" {
  description = "Identity GitHub Actions uses on Google Cloud"
  value       = google_service_account.deploy.email
}
