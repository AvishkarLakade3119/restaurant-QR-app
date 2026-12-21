# GitHub Actions -> AWS without stored keys (OIDC), allowed to do exactly one thing:
# run the "deploy" command document on this one server.

variable "create_oidc_provider" {
  description = "false = use the GitHub OIDC provider already in this account (created earlier by infra/bootstrap). true = create it."
  type        = bool
  default     = false
}

resource "aws_iam_openid_connect_provider" "github" {
  count           = var.create_oidc_provider ? 1 : 0
  url             = "https://token.actions.githubusercontent.com"
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = ["6938fd4d98bab03faadb97b34396831e3780aea1"]
}

data "aws_iam_openid_connect_provider" "github" {
  count = var.create_oidc_provider ? 0 : 1
  url   = "https://token.actions.githubusercontent.com"
}

locals {
  oidc_arn = var.create_oidc_provider ? aws_iam_openid_connect_provider.github[0].arn : data.aws_iam_openid_connect_provider.github[0].arn
}

# ------------------------------------------------------------------ the only command CI may run
resource "aws_ssm_document" "deploy" {
  name            = "${var.name}-deploy"
  document_type   = "Command"
  document_format = "JSON"
  content = jsonencode({
    schemaVersion = "2.2"
    description   = "Deploy an image tag to the restaurant app (runs /opt/rqa/deploy.sh)"
    parameters = {
      Tag = {
        type           = "String"
        description    = "Image tag, for example sha-1a2b3c4d5e6f"
        allowedPattern = "^sha-[0-9a-f]{12}$"
      }
      Ref = {
        type           = "String"
        description    = "Git commit (40 hex characters) or main that holds the deployment files"
        default        = "main"
        allowedPattern = "^([0-9a-f]{40}|main)$"
      }
    }
    mainSteps = [{
      action = "aws:runShellScript"
      name   = "deploy"
      inputs = {
        timeoutSeconds = "900"
        runCommand     = ["/opt/rqa/deploy.sh {{ Tag }} {{ Ref }}"]
      }
    }]
  })
}

# ------------------------------------------------------------------ role GitHub assumes
data "aws_iam_policy_document" "deploy_trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.oidc_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    # Only the job that runs in the "staging" environment of THIS repository.
    condition {
      test     = "StringEqualsIgnoreCase"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [var.github_subject]
    }
  }
}

resource "aws_iam_role" "deploy" {
  name                 = "${var.name}-github-deploy"
  assume_role_policy   = data.aws_iam_policy_document.deploy_trust.json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "deploy" {
  statement {
    sid     = "RunTheDeployDocumentOnThisServerOnly"
    actions = ["ssm:SendCommand"]
    resources = [
      "arn:aws:ec2:${var.aws_region}:${data.aws_caller_identity.current.account_id}:instance/${aws_instance.app.id}",
      "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:document/${aws_ssm_document.deploy.name}",
    ]
  }
  statement {
    sid       = "ReadTheResult"
    actions   = ["ssm:GetCommandInvocation", "ssm:ListCommandInvocations"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "deploy" {
  name   = "deploy-via-ssm"
  role   = aws_iam_role.deploy.id
  policy = data.aws_iam_policy_document.deploy.json
}

output "deploy_role_arn" {
  description = "GitHub repository variable AWS_DEPLOY_ROLE_ARN"
  value       = aws_iam_role.deploy.arn
}

variable "github_subject" {
  description = "Exact identity GitHub presents for the staging environment (owner and repository carry permanent numeric IDs)."
  type        = string
  default     = "repo:AvishkarLakade3119@90135361/restaurant-QR-app@1497432220:environment:staging"
}
