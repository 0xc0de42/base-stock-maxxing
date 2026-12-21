variable "aws_account_id" {
  description = "Expected AWS account; prevents provisioning in another account."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "Supply a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "AWS region with the selected Lightsail blueprint and bundle."
  type        = string
}

variable "availability_zone" {
  description = "Lightsail availability zone in the selected region."
  type        = string
  validation {
    condition     = startswith(var.availability_zone, var.region)
    error_message = "The availability zone must belong to the selected region."
  }
}

variable "environment" {
  type        = string
  description = "Separate state and instance per environment."
  default     = "stage"
  validation {
    condition     = contains(["dev", "stage", "prod"], var.environment)
    error_message = "Environment must be dev, stage, or prod."
  }
}

variable "ssh_key_pair_name" {
  description = "Existing Lightsail key pair in this region. Never supply private keys."
  type        = string
  validation {
    condition     = length(trimspace(var.ssh_key_pair_name)) > 0
    error_message = "An existing Lightsail SSH key pair name is required."
  }
}

variable "ssh_cidrs" {
  description = "Explicit operator IPv4 addresses allowed to access SSH."
  type        = set(string)
  validation {
    condition = length(var.ssh_cidrs) > 0 && alltrue([
      for cidr in var.ssh_cidrs : can(cidrnetmask(cidr)) && endswith(cidr, "/32")
    ])
    error_message = "Supply at least one operator IPv4 /32; public SSH ranges are not allowed."
  }
}
