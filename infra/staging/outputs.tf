output "instance_name" {
  value = aws_lightsail_instance.staging.name
}
output "public_ipv4" {
  value = aws_lightsail_static_ip.staging.ip_address
}
output "region" {
  value = "ap-northeast-1"
}
output "ssm_role" {
  value = aws_iam_role.staging_ssm.name
}
