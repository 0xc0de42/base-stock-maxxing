# Lightsail is not an EC2 managed instance. Enrollment uses a one-use SSM hybrid activation.
# Create activations outside Terraform to avoid persisting their codes in state.
resource "aws_iam_role" "staging_ssm" {
  name = "fusion-staging-tokyo-ssm"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ssm.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
  tags = local.tags
}

resource "aws_iam_role_policy_attachment" "staging_ssm" {
  role       = aws_iam_role.staging_ssm.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}
