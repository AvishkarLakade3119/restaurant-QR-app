variable "aws_region" {
  description = "AWS region for the registry (Mumbai)."
  type        = string
  default     = "ap-south-1"
}

variable "github_repo" {
  description = "GitHub repository allowed to push images, as OWNER/REPO (for example myuser/restaurant-qr-app)."
  type        = string
}

variable "ecr_repository_name" {
  type    = string
  default = "restaurant-qr-app"
}

variable "create_oidc_provider" {
  description = "Set to false if this AWS account already has the GitHub OIDC provider (only one per account is allowed)."
  type        = bool
  default     = true
}

variable "keep_tagged_images" {
  type    = number
  default = 30
}
