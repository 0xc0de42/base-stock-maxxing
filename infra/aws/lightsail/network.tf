resource "aws_lightsail_static_ip" "backend" {
  name = local.static_ip_name
  lifecycle {
    prevent_destroy = true
  }
}

# Stays on the source until an operator explicitly selects the verified target.
resource "aws_lightsail_static_ip_attachment" "backend" {
  static_ip_name = aws_lightsail_static_ip.backend.name
  instance_name  = local.target_serving ? aws_lightsail_instance.target[0].name : aws_lightsail_instance.backend.name
}

# This resource owns the complete public firewall. Internal API/RPC ports stay closed.
resource "aws_lightsail_instance_public_ports" "backend" {
  instance_name = aws_lightsail_instance.backend.name
  port_info {
    protocol          = "tcp"
    from_port         = 22
    to_port           = 22
    cidrs             = var.ssh_cidrs
    cidr_list_aliases = var.ssh_cidr_list_aliases
  }
  port_info {
    protocol  = "tcp"
    from_port = 80
    to_port   = 80
    cidrs     = ["0.0.0.0/0"]
  }
  port_info {
    protocol  = "tcp"
    from_port = 443
    to_port   = 443
    cidrs     = ["0.0.0.0/0"]
  }
}
