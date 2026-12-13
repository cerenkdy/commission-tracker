# Commission Tracker - Term project for CSE 415 Fundamentals of Cloud Computing.
## Ceren Karadayi

A small web app for an artist. Each commission is saved with its client name, title, submission
date, status (waitlist, in progress, delivered), payment state, delivery date, and showcase and
delivery files. A client can get a private, read-only page that shows only their own commissions.


- **Live app:** https://commissions-1025267762680.europe-west1.run.app (available only while the environment is running)
- **Demo video:** 

## Architecture

```mermaid
flowchart LR
  user([Artist / client browser])

  subgraph MS[Microsoft]
    entra[Entra ID<br/>sign-in]
  end

  subgraph GA[Google Analytics]
    ga4[GA4<br/>upload_artwork event]
  end

  subgraph GCP[Google Cloud - europe-west1]
    run[Cloud Run<br/>web page + API]
    fs[(Firestore<br/>commissions)]
    gsm[Secret Manager]
    ar[Artifact Registry]
  end

  subgraph AWS[AWS - eu-north-1]
    s3[(S3 private bucket<br/>artwork files)]
    fn[Lambda<br/>runs on upload]
    asm[Secrets Manager]
  end

  user -- 1. sign in --> entra
  user -- 2. page + API calls with token --> run
  user -- 4. upload with signed link --> s3
  user -. custom event .-> ga4
  run -- validates token keys --> entra
  run --> fs
  run -- reads AWS key + shared secret --> gsm
  run -- 3. creates signed links --> s3
  s3 -- 5. object created event --> fn
  fn -- reads shared secret --> asm
  fn -- 6. marks file processed --> run
```

How one upload flows:

1. The artist signs in with Microsoft Entra ID in the browser.
2. The page calls the API on Cloud Run and sends the token. The API checks the token's signature,
   issuer and audience.
3. The API saves the commission in Firestore and asks AWS for a signed upload link.
4. The browser uploads the file straight to the private S3 bucket with that link.
5. S3 fires an "object created" event, which starts the Lambda function.
6. The function reads the file's size and type, then calls the API, which marks the commission
   as processed.

The two clouds communicate in both directions: the API on Google Cloud creates signed S3 links,
and the Lambda function on AWS calls the API after each upload.


## Which component runs where, and why

| Requirement | Service | Cloud | Why |
|---|---|---|---|
| Web interface | Cloud Run (static page served by the API container) | Google Cloud | One container to deploy, no extra hosting service, no cross-site setup |
| Backend API | Cloud Run | Google Cloud | Scales to zero, free tier covers this app |
| Database | Firestore | Google Cloud | Serverless, free daily quota, next to the API |
| Object storage | S3, all public access blocked | AWS | Files are only reachable through short-lived signed links |
| Serverless function | Lambda, triggered by the S3 upload event | AWS | The trigger and the bucket are in the same cloud; no cost when idle |
| Secrets | Google Secret Manager and AWS Secrets Manager | Both | Each cloud reads secrets from its own vault |
| Authentication | Microsoft Entra ID | Microsoft | MSAL in the browser, token validation in the API |
| Analytics | Google Analytics 4 | Google | Custom event `upload_artwork` |
| Infrastructure as code | Terraform (`infra/aws`, `infra/gcp`) | Both | One stack per cloud, remote state in Cloud Storage |
| CI/CD | GitHub Actions | GitHub | OIDC login to both clouds, no stored cloud keys |

### Secrets

| Secret | Stored in | Used by |
|---|---|---|
| AWS access key ID and secret key of the API's S3-only user | Google Secret Manager | Cloud Run (as environment variables from secret references) |
| Shared secret for the Lambda callback | Google Secret Manager and AWS Secrets Manager | Cloud Run checks it; Lambda sends it |

Terraform creates these values and writes them to the vaults. Nothing secret is in the code, in
the repository, in GitHub settings or in plain app settings. The Lambda function only has the
address (ARN) of its secret as a setting, not the value.

## Repository layout

```
app/server        API (Node.js, Express)
app/web           front end (plain JavaScript, built with Vite)
app/Dockerfile    builds one image with both
lambda/           the function that runs on upload (Python)
infra/aws         Terraform: S3, Lambda, Secrets Manager, IAM, GitHub OIDC
infra/gcp         Terraform: Cloud Run, Firestore, Secret Manager, Artifact Registry, GitHub OIDC
.github/workflows pr.yml (checks + terraform plan), deploy.yml (apply + deploy)
```

## How to deploy

Tools: Terraform, gcloud CLI, AWS CLI, git. You need to be logged in to both clouds.

First deployment, from a local machine:

```
gcloud services enable run.googleapis.com artifactregistry.googleapis.com firestore.googleapis.com secretmanager.googleapis.com iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com cloudresourcemanager.googleapis.com serviceusage.googleapis.com

cd infra/aws
terraform init
terraform apply

cd ../gcp
terraform init
terraform apply
```

Apply AWS first: the Google Cloud stack reads the AWS outputs from the remote state.

After that, every change goes through GitHub:

1. Open a pull request. `pr.yml` checks the code and runs `terraform plan` for both stacks.
2. Merge to `main`. `deploy.yml` runs `terraform apply`, builds the image and deploys it to Cloud Run.

To remove everything:

```
cd infra/gcp
terraform destroy

cd ../aws
terraform destroy
```

## Manual steps

Resources created by hand instead of with Terraform:

| Resource | Reason |
|---|---|
| Terraform state bucket `ceren-term-project-tfstate` | Must exist before Terraform can run |
| Budget alerts (USD 5) on both accounts | Created in the billing console of each account |
| Entra ID app registration | The app is registered in a personal directory (single tenant, single-page application, no client secret) |
| GA4 property and data stream | Not a resource on AWS or Google Cloud |
| First `terraform apply` from a local machine | Creates the OIDC resources that the pipeline needs to log in |
| IAM user `terraform-local` on AWS | Used only for the first apply |

## Cost

| Service | Estimate |
|---|---|
| Cloud Run, Firestore, Artifact Registry, Secret Manager, Cloud Storage | USD 0 (free tier) |
| Lambda, S3 | USD 0 (free tier) |
| AWS Secrets Manager, 1 secret | about USD 0.40 per month, covered by free credits |
| Microsoft Entra ID | USD 0 (free plan) |
| **Total** | **about USD 0** |


Budget List:

![Google Cloud budget](docs/gc-budget-limit.png)

![AWS budget](docs/aws-budget-limit.png)


## Contribution

Individual project.

| Member | Contribution |
|---|---|
| Ceren Karadayı | Application, Terraform for both clouds, CI/CD pipelines, documentation, demo video |