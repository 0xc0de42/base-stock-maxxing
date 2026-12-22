locals {
  name = "fusion-${var.environment}"
}

resource "aws_lightsail_instance" "backend" {
  name              = local.name
  availability_zone = var.availability_zone
  blueprint_id      = "ubuntu_24_04"
  bundle_id         = "medium_3_0"
  ip_address_type   = "ipv4"
  key_pair_name     = var.ssh_key_pair_name
  tags = {
    Project     = "base-stock-maxxing"
    Environment = var.environment
    ManagedBy   = "terraform"
  }

  lifecycle {
    prevent_destroy = true
    postcondition {
      condition     = self.cpu_count == 2 && self.ram_size == 4
      error_message = "The selected bundle must provide 2 vCPUs and 4 GB RAM."
    }
  }
}
