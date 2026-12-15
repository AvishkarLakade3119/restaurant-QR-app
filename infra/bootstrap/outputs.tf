output "ecr_repository_name" {
  value = aws_ecr_repository.app.name
}

output "ecr_repository_url" {
  value = aws_ecr_repository.app.repository_url
}

output "github_ci_role_arn" {
  description = "Put this in the GitHub repository variable AWS_ROLE_ARN."
  value       = aws_iam_role.github_ci.arn
}

output "aws_region" {
  value = var.aws_region
}
