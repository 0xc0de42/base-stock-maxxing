mock_provider "aws" {
  mock_resource "aws_lightsail_instance" {
    defaults = {
      cpu_count = 2
      ram_size  = 4
    }
  }
}

variables {
  aws_account_id    = "123456789012"
  region            = "eu-central-1"
  availability_zone = "eu-central-1a"
  ssh_key_pair_name = "test-only"
  ssh_cidrs         = ["192.0.2.1/32"]
}

run "host_contract" {
  command = plan
  assert {
    condition     = aws_lightsail_instance.backend.bundle_id == "medium_3_0"
    error_message = "Use the selected 4 GB bundle."
  }
  assert {
    condition     = toset([for rule in aws_lightsail_instance_public_ports.backend.port_info : rule.from_port]) == toset([22, 80, 443])
    error_message = "Only SSH and web ingress may be public; internal RPC/API ports must remain closed."
  }
  assert {
    condition     = alltrue([for rule in aws_lightsail_instance_public_ports.backend.port_info : rule.cidrs == var.ssh_cidrs if rule.from_port == 22])
    error_message = "SSH must be restricted to operator addresses."
  }
  assert {
    condition = alltrue([
      for rule in aws_lightsail_instance_public_ports.backend.port_info :
      rule.protocol == "tcp" && rule.to_port == rule.from_port && rule.cidrs == toset(["0.0.0.0/0"])
      if rule.from_port != 22
    ])
    error_message = "Caddy's ingress needs TCP 80 (ACME HTTP-01) and 443 open to all IPv4 clients."
  }
  assert {
    condition     = aws_lightsail_static_ip_attachment.backend.static_ip_name == aws_lightsail_static_ip.backend.name && aws_lightsail_static_ip_attachment.backend.instance_name == aws_lightsail_instance.backend.name
    error_message = "The HTTPS hostnames' A records need the static IP attached to this instance."
  }
}

run "reject_public_ssh" {
  command = plan
  variables { ssh_cidrs = ["0.0.0.0/0"] }
  expect_failures = [var.ssh_cidrs]
}

run "reject_wrong_zone" {
  command = plan
  variables { availability_zone = "us-east-1a" }
  expect_failures = [var.availability_zone]
}
