data "aws_caller_identity" "current" {}


# Object storage: private bucket for artwork files


resource "aws_s3_bucket" "artwork" {
  bucket        = var.bucket_name
  force_destroy = true # lets "terraform destroy" remove the bucket with files in it
}

resource "aws_s3_bucket_public_access_block" "artwork" {
  bucket = aws_s3_bucket.artwork.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# The browser uploads straight to S3 with a signed link, so S3 must accept
# requests that come from the web app's address.
resource "aws_s3_bucket_cors_configuration" "artwork" {
  bucket = aws_s3_bucket.artwork.id

  cors_rule {
    allowed_methods = ["PUT", "GET", "HEAD"]
    allowed_origins = [var.api_url, "http://localhost:8080"]
    allowed_headers = ["*"]
    expose_headers  = ["ETag"]
    max_age_seconds = 3000
  }
}


# Secret: shared secret for the Lambda -> API call


resource "random_password" "internal" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "internal" {
  name                    = "commission-tracker/internal-secret"
  description             = "Shared secret the Lambda function sends to the API on Cloud Run"
  recovery_window_in_days = 0 # delete at once on destroy, so the name can be reused
}

resource "aws_secretsmanager_secret_version" "internal" {
  secret_id     = aws_secretsmanager_secret.internal.id
  secret_string = random_password.internal.result
}


# Serverless function: runs on every upload to the bucket


data "archive_file" "lambda" {
  type             = "zip"
  source_file      = "${path.module}/../../lambda/handler.py"
  output_path      = "${path.module}/build/lambda.zip"
  output_file_mode = "0666"
}

resource "aws_iam_role" "lambda" {
  name = "commission-tracker-lambda"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "lambda_logs" {
  role       = aws_iam_role.lambda.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "lambda" {
  name = "read-artwork-and-secret"
  role = aws_iam_role.lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${aws_s3_bucket.artwork.arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = aws_secretsmanager_secret.internal.arn
      }
    ]
  })
}

resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/commission-tracker-processor"
  retention_in_days = 7
}

resource "aws_lambda_function" "processor" {
  function_name    = "commission-tracker-processor"
  role             = aws_iam_role.lambda.arn
  runtime          = "python3.13"
  handler          = "handler.handler"
  filename         = data.archive_file.lambda.output_path
  source_code_hash = data.archive_file.lambda.output_base64sha256
  timeout          = 15
  memory_size      = 128

  environment {
    variables = {
      API_URL    = var.api_url
      SECRET_ARN = aws_secretsmanager_secret.internal.arn # the address of the secret, not its value
    }
  }

  depends_on = [
    aws_cloudwatch_log_group.lambda,
    aws_iam_role_policy_attachment.lambda_logs,
  ]
}

resource "aws_lambda_permission" "s3" {
  statement_id   = "AllowS3Invoke"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.processor.function_name
  principal      = "s3.amazonaws.com"
  source_arn     = aws_s3_bucket.artwork.arn
  source_account = data.aws_caller_identity.current.account_id
}

# The event trigger: any new object under uploads/ calls the function.
resource "aws_s3_bucket_notification" "artwork" {
  bucket = aws_s3_bucket.artwork.id

  lambda_function {
    lambda_function_arn = aws_lambda_function.processor.arn
    events              = ["s3:ObjectCreated:*"]
    filter_prefix       = "uploads/"
  }

  depends_on = [aws_lambda_permission.s3]
}


# Identity for the API on Google Cloud: may only touch files in this bucket.
# Its key is stored in Google Secret Manager by the gcp stack.


resource "aws_iam_user" "api" {
  name = "commission-tracker-api"
}

resource "aws_iam_user_policy" "api" {
  name = "artwork-files-only"
  user = aws_iam_user.api.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"]
      Resource = "${aws_s3_bucket.artwork.arn}/uploads/*"
    }]
  })
}

resource "aws_iam_access_key" "api" {
  user = aws_iam_user.api.name
}


# CI/CD: GitHub Actions logs in through OIDC (no stored AWS keys in GitHub)


resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

resource "aws_iam_role" "github_deploy" {
  name = "github-deploy"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
        }
        # Only workflows from this one repository may use the role.
        StringLike = {
          "token.actions.githubusercontent.com:sub" = "repo:cerenkdy@128895754/commission-tracker@1495016003:*"
        }
      }
    }]
  })
}

# Broad on purpose: Terraform in the pipeline manages IAM, S3, Lambda and
# Secrets Manager. Listed in the README.

resource "aws_iam_role_policy_attachment" "github_deploy_admin" {
  role       = aws_iam_role.github_deploy.name
  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
}
