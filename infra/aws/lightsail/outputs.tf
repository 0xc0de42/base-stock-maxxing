locals {
  serving_host = local.target_serving ? aws_lightsail_instance.target[0] : aws_lightsail_instance.backend
}

output "backend" {
  description = "The host holding the static IP, for the separate application deployment workflow."
  value = {
    instance_name     = local.serving_host.name
    region            = var.region
    availability_zone = local.serving_host.availability_zone
    public_ip         = aws_lightsail_static_ip.backend.ip_address
    username          = local.serving_host.username
    bundle_id         = local.serving_host.bundle_id
  }
}

output "target" {
  description = "The replacement host, or null. Its ARN and host key must reach the deploy policy and workflows before the switch."
  value = one([for host in aws_lightsail_instance.target : {
    instance_name = host.name
    arn           = host.arn
    username      = host.username
    bundle_id     = host.bundle_id
    serving       = local.target_serving
  }])
}
