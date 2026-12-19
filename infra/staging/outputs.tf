output "public_ip" {
  value = aws_eip.app.public_ip
}

output "hostname" {
  description = "Free HTTPS-capable hostname for testing (no domain needed)."
  value       = "${replace(aws_eip.app.public_ip, ".", "-")}.sslip.io"
}

output "instance_id" {
  value = aws_instance.app.id
}

output "connect_in_console" {
  description = "Open this, choose the Session Manager tab, click Connect."
  value       = "https://${var.aws_region}.console.aws.amazon.com/ec2/home?region=${var.aws_region}#Instances:instanceId=${aws_instance.app.id}"
}
