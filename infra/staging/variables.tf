variable "aws_region" {
  type    = string
  default = "ap-south-1"
}

variable "name" {
  type    = string
  default = "rqa-staging"
}

variable "instance_type" {
  description = "t3.small (2 GB) is eligible on the AWS Free plan. t3.micro (1 GB) also works for light testing."
  type        = string
  default     = "t3.small"
}

variable "disk_gb" {
  type    = number
  default = 30
}

variable "image" {
  description = "Container image repository (without a tag). Must be lowercase."
  type        = string
  default     = "ghcr.io/avishkarlakade3119/restaurant-qr-app"
}

variable "github_repo" {
  description = "OWNER/REPO that holds deploy/server/ (public), used to fetch deployment files."
  type        = string
  default     = "AvishkarLakade3119/restaurant-QR-app"
}

variable "git_ref" {
  description = "Branch or commit the server fetches deploy.sh from at first boot."
  type        = string
  default     = "main"
}

variable "ssm_prefix" {
  description = "Parameter Store path that holds this environment's settings and secrets."
  type        = string
  default     = "/rqa/staging"
}

variable "environment" {
  description = "staging or production. Production blocks deploys on unsafe configuration."
  type        = string
  default     = "staging"
}
