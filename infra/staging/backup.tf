# Two independent safety nets:
#  1. Nightly app-level backups (database + photos) to a private, encrypted S3 bucket, written by /opt/rqa/backup.sh.
#  2. Daily whole-disk snapshots of the server (EBS) by AWS Data Lifecycle Manager.

variable "backup_retention_days" {
  description = "How long backups stay in S3."
  type        = number
  default     = 35
}

variable "snapshot_retention_days" {
  description = "How many daily disk snapshots to keep."
  type        = number
  default     = 14
}

locals {
  backup_bucket = "${var.name}-backups-${data.aws_caller_identity.current.account_id}"
}

# ------------------------------------------------------------------ S3 bucket for backups
resource "aws_s3_bucket" "backups" {
  bucket = local.backup_bucket
}

resource "aws_s3_bucket_public_access_block" "backups" {
  bucket                  = aws_s3_bucket.backups.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "backups" {
  bucket = aws_s3_bucket.backups.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "backups" {
  bucket = aws_s3_bucket.backups.id
  rule {
    id     = "expire-old-backups"
    status = "Enabled"
    filter {}
    expiration {
      days = var.backup_retention_days
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 2
    }
  }
}

data "aws_iam_policy_document" "backups_bucket" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.backups.arn,
      "${aws_s3_bucket.backups.arn}/*",
    ]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "backups" {
  bucket     = aws_s3_bucket.backups.id
  policy     = data.aws_iam_policy_document.backups_bucket.json
  depends_on = [aws_s3_bucket_public_access_block.backups]
}

# ------------------------------------------------------------------ the server may add and read backups, never delete them
data "aws_iam_policy_document" "instance_backups" {
  statement {
    sid       = "WriteAndReadBackups"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${aws_s3_bucket.backups.arn}/*"]
  }
  statement {
    sid       = "ListBackups"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.backups.arn]
  }
}

resource "aws_iam_role_policy" "instance_backups" {
  name   = "backups-bucket"
  role   = aws_iam_role.app.id
  policy = data.aws_iam_policy_document.instance_backups.json
}

# The deploy script reads every parameter under the prefix into the server's settings.
resource "aws_ssm_parameter" "backup_bucket" {
  name  = "${var.ssm_prefix}/BACKUP_BUCKET"
  type  = "String"
  value = aws_s3_bucket.backups.bucket
}

# ------------------------------------------------------------------ daily disk snapshots (AWS Data Lifecycle Manager)
data "aws_iam_policy_document" "dlm_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["dlm.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "dlm" {
  name               = "${var.name}-snapshots"
  assume_role_policy = data.aws_iam_policy_document.dlm_trust.json
}

resource "aws_iam_role_policy_attachment" "dlm" {
  role       = aws_iam_role.dlm.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole"
}

resource "aws_dlm_lifecycle_policy" "daily" {
  description        = "Daily snapshots of ${var.name}, keep ${var.snapshot_retention_days}"
  execution_role_arn = aws_iam_role.dlm.arn
  state              = "ENABLED"

  policy_details {
    resource_types = ["INSTANCE"]
    target_tags = {
      Backup = "daily"
    }

    schedule {
      name = "daily"
      create_rule {
        interval      = 24
        interval_unit = "HOURS"
        times         = ["20:00"]
      }
      retain_rule {
        count = var.snapshot_retention_days
      }
      copy_tags = true
    }
  }
}

output "backup_bucket" {
  description = "S3 bucket that holds the nightly backups."
  value       = aws_s3_bucket.backups.bucket
}
