output "backend" {
  description = "Host identity for the separate application deployment workflow."
  value = {
    instance_name     = aws_lightsail_instance.backend.name
    region            = var.region
    availability_zone = var.availability_zone
    public_ip         = aws_lightsail_static_ip.backend.ip_address
    username          = aws_lightsail_instance.backend.username
    bundle_id         = aws_lightsail_instance.backend.bundle_id
  }
}
