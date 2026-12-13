output "bucket_name" {
  description = "Private artwork bucket"
  value       = aws_s3_bucket.artwork.bucket
}

output "lambda_function" {
  description = "Function triggered by uploads"
  value       = aws_lambda_function.processor.function_name
}

output "deploy_role_arn" {
  description = "Role that GitHub Actions assumes through OIDC"
  value       = aws_iam_role.github_deploy.arn
}

# The three outputs below are read by the gcp stack (from the remote state)
# and stored in Google Secret Manager. They are never printed.

output "api_access_key_id" {
  value     = aws_iam_access_key.api.id
  sensitive = true
}

output "api_secret_access_key" {
  value     = aws_iam_access_key.api.secret
  sensitive = true
}

output "internal_secret" {
  value     = random_password.internal.result
  sensitive = true
}
