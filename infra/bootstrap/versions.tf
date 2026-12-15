terraform {
  required_version = ">= 1.6"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
  }
  # Phase 1 uses local state. In Phase 2 move it to S3 + DynamoDB locking:
  # backend "s3" { bucket = "...", key = "bootstrap/terraform.tfstate", region = "ap-south-1", dynamodb_table = "..." }
}

provider "aws" {
  region = var.aws_region
  default_tags {
    tags = { Project = "restaurant-qr-app", ManagedBy = "terraform", Stack = "bootstrap" }
  }
}
