resource "aws_s3_bucket" "videos" {
  bucket        = "${var.name}-${data.aws_caller_identity.me.account_id}-videos"
  force_destroy = false
}

resource "aws_s3_bucket_public_access_block" "videos" {
  bucket                  = aws_s3_bucket.videos.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "videos" {
  bucket = aws_s3_bucket.videos.id
  rule { object_ownership = "BucketOwnerEnforced" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "videos" {
  bucket = aws_s3_bucket.videos.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "videos" {
  bucket = aws_s3_bucket.videos.id
  rule {
    id     = "expire-staging-videos"
    status = "Enabled"
    filter { prefix = "videos/" }
    expiration { days = 30 }
    abort_incomplete_multipart_upload { days_after_initiation = 1 }
  }
}

data "aws_iam_policy_document" "videos_tls_only" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.videos.arn, "${aws_s3_bucket.videos.arn}/*"]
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

resource "aws_s3_bucket_policy" "videos_tls_only" {
  bucket = aws_s3_bucket.videos.id
  policy = data.aws_iam_policy_document.videos_tls_only.json
}

data "aws_iam_policy_document" "backend_videos" {
  statement {
    sid       = "UploadAndPresignVideoObjects"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${aws_s3_bucket.videos.arn}/videos/*"]
  }
}

resource "aws_iam_role_policy" "backend_videos" {
  name   = "${var.name}-video-objects"
  role   = aws_iam_role.task.id
  policy = data.aws_iam_policy_document.backend_videos.json
}
