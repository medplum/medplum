---
id: aws-cdk-settings
title: AWS CDK Settings Reference
weight: 30
---

{{< warning >}}

`@medplum/cdk` is deprecated and will not receive new features. Medplum is moving its infrastructure as code to Terraform.

{{< /warning >}}

When deploying Medplum on AWS using the provided CDK, you will need to create a configuration file to define your infrastructure settings. This is a JSON file that contains all of the custom infrastructure configuration settings for your environment.

Here is a full example for the Medplum staging environment. See the detailed information for each setting below.

```json
{
  "name": "staging",
  "stackName": "MedplumStagingStack",
  "accountNumber": "647991932601",
  "region": "us-east-1",
  "domainName": "medplum.com",
  "apiDomainName": "api.staging.medplum.com",
  "apiPort": 5000,
  "apiSslCertArn": "arn:aws:acm:us-east-1:647991932601:certificate/159b257b-a180-49c6-b188-4dc962d8e708",
  "appDomainName": "app.staging.medplum.com",
  "appSslCertArn": "arn:aws:acm:us-east-1:647991932601:certificate/b0d65b27-2ea8-4377-82e1-c41aa067655b",
  "storageBucketName": "medplum-staging-storage",
  "storageDomainName": "storage.staging.medplum.com",
  "storageSslCertArn": "arn:aws:acm:us-east-1:647991932601:certificate/2205bb8c-7da9-4992-b8ec-c2c79b43b586",
  "storagePublicKey": "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA3cnmD3HQbJU7WTGT2ZSO\nLt71c+xQ91m5FAzdFagfkQAG0CeyzHq8VzjLPinLDlOWCwQXfunjoBMP7iyVt/pE\n46ngR55In3UlzsMySHpUAi740u6oh0VeJOZA1x/FrVRYsxFx4XFJ92gcs5VvdT66\nwWTX7KznaIrxIvTWz384ogqXfg41QeoIISM2YUjqSMkyx7wY3xGrFvG5UuAAivbr\ni/ZZkkM2q9frpidpJx4evIuaHZS8fstbHFDbbFFqDMyuk7eAJRea1KH5TsjCHvTK\n5ANRyzq+mty47TKrI+2AQsxjH4mel2lC/at3udgtmfz1MTT7daFWfDKsVn8h3DsA\nJwIDAQAB\n-----END PUBLIC KEY-----",
  "maxAzs": 2,
  "rdsInstances": 1,
  "desiredServerCount": 1,
  "serverImage": "medplum/medplum-server:4.0",
  "serverMemory": 512,
  "serverCpu": 256,
  "loadBalancerLoggingEnabled": true,
  "loadBalancerLoggingBucket": "medplum-logs-us-east-1",
  "loadBalancerLoggingPrefix": "elb-staging",
  "clamscanEnabled": true,
  "clamscanLoggingBucket": "medplum-logs-us-east-1",
  "clamscanLoggingPrefix": "clamscan"
}
```

### name

The short name of your environment. This should be unique among your Medplum deployments. This will be used as part of Parameter Store path and CloudWatch Logs path. For example, `prod` or `staging`.

### stackName

The long name of your environment. This will be included in many of the AWS resource names created by CDK. For example, `MyMedplumStack` or `MedplumStagingStack`.

### accountNumber

Your AWS account number. A 12-digit number, such as 123456789012, that uniquely identifies an AWS account. Account IDs are not considered sensitive information.

### region

The AWS region where you want to deploy.

### domainName

The domain name that represents the common root for all subdomains. For example, `medplum.com`, `staging.medplum.com`, or `my-med-app.io`.

### vpcId

Optional preexisting VPC ID. Use this to import an existing VPC. If this setting is not present or empty, a new VPC will be created.

### apiDomainName

The domain name of the API server. This should be a subdomain of `domainName`. For example, `api.medplum.com` or `api.staging.medplum.com`.

### apiPort

The port number that the API server binds to inside the Docker image. By default, you should use `8103`. In some cases, you may need to use `5000`.

### apiSslCertArn

The ARN of the ACM Certificate for the API server domain that you registered before.

### apiInternetFacing

Optional flag that controls whether the load balancer has an internet-routable address. Default is `true`.

### apiWafIpSetArn

Optional ARN of the WAF IP Set to use for the API server load balancer. When set, the WAF will use the IP Set as an "allow" list, and default to "block". The IP Set must be in the correct region.

### appDomainName

The domain name of the app server. This should be a subdomain of `domainName`. For example, `app.medplum.com` or `app.staging.medplum.com`.

### appSslCertArn

The ARN of the ACM Certificate for the app server domain that you registered before.

### appApiProxy

Optional flag that adds an HTTP proxy from app `/api/` to the API server. Default is false.

### appWafIpSetArn

Optional ARN of the WAF IP Set to use for the app CloudFront Distribution. When set, the WAF will use the IP Set as an "allow" list, and default to "block". The IP Set must be in the special "Global (CloudFront)" region.

### storageBucketName

The name of the S3 bucket for file storage that you created before.

### storageDomainName

The domain name that will be used to access the file storage using presigned URLs. For example, `storage.medplum.com`.

### storageSslCertArn

The ARN of the ACM Certificate for the storage server domain that you registered before.

### storagePublicKey

The contents of the public key file that you created before. By default, the file name is `public.pem`. The contents should start with `-----BEGIN PUBLIC KEY-----`.

### storageWafIpSetArn

Optional ARN of the WAF IP Set to use for the storage CloudFront Distribution. When set, the WAF will use the IP Set as an "allow" list, and default to "block". The IP Set must be in the special "Global (CloudFront)" region.

### wafBlockRules

Optional list of AWS managed rule groups to switch from "count" to "block" on every WAF (API, app, storage, and mTLS). By default, all managed rule groups only count matching requests, which records them in WAF metrics and logs without blocking them. Valid values are `AWSManagedRulesCommonRuleSet`, `AWSManagedRulesAmazonIpReputationList`, `AWSManagedRulesSQLiRuleSet`, `AWSManagedRulesLinuxRuleSet`, and `AWSManagedRulesAnonymousIpList`. Some rules within these groups are excluded by Medplum and keep counting; for example, `AWSManagedRulesAnonymousIpList` excludes `HostingProviderIPList` so that server-to-server traffic from cloud providers is not blocked. Review WAF logs for false positives before blocking a rule group.

### wafBlockedIpAddresses

Optional list of IP addresses or CIDR ranges to block on every WAF, such as `["203.0.113.4", "2001:db8::/32"]`. Addresses without a prefix length block a single address. The list is managed as WAF IP Sets, one per IP version, and is evaluated before all other WAF rules, including the IP allow lists.

### wafLogFilterLabels

Optional list of WAF labels, such as `["awswaf:managed:aws:amazon-ip-list:AWSManagedIPReputationList"]`, that limits WAF logging to requests that were blocked or that have one of these labels. Requires `wafLogGroupName`. Labels must be fully qualified; see the [AWS managed rule groups list](https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-list.html) for the labels each rule adds. Use this to measure what a counting rule group would block without logging every request. By default, all requests are logged.

### storageBotInputExpirationDays

Optional number of days after which bot inputs written by the server [`storeBotInput`](/docs/self-hosting/server-config#storebotinput) setting are deleted. When set, the storage bucket gets lifecycle rules scoped to the `bot/` prefix; other objects, such as Binary content, are unaffected. Because the bucket is versioned, the expired version is permanently removed one day after expiration. By default, bot inputs are kept indefinitely.

### maxAzs

The maximum number of availability zones to use. If you want to use all availability zones, choose a large number such as 99. If you want to restrict the number, for example to manage EIP limits, then choose a small number such as 1 or 2.

### s3GatewayEndpointEnabled

Optional flag that adds an [S3 gateway endpoint](https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-s3.html) to the route tables of the VPC's private subnets. S3 requests from private subnets to buckets in the same region then bypass the NAT gateways, which charge per GB processed. Gateway endpoints have no hourly or per-GB charge. Default is `false`.

With the endpoint, S3 sees requests from private subnets as coming from private VPC addresses, not the NAT gateway's public IP. Bucket policies that match `aws:SourceIp` will no longer match those requests; use `aws:SourceVpc` or `aws:SourceVpce` instead. When using `vpcId`, the VPC must have private subnets with egress, and their route tables must not already route through another S3 gateway endpoint.

### vpcInterfaceEndpoints

Optional list of AWS service names, such as `["logs", "s3tables"]`, to reach from the VPC's private subnets through [interface VPC endpoints](https://docs.aws.amazon.com/vpc/latest/privatelink/create-interface-endpoint.html) instead of the NAT gateways. Each name is the last part of the endpoint service name `com.amazonaws.<region>.<name>`. Each endpoint is placed in one private subnet per availability zone, has private DNS enabled, and gets a security group allowing HTTPS from the VPC CIDR. Default is no endpoints.

Interface endpoints are billed per hour in each availability zone and per GB processed, at lower rates than NAT gateway data processing. They pay off for services with heavy traffic from private subnets: for example `logs` for container logs written by the `awslogs` driver.

Private DNS applies to the whole VPC: every client in it, not only Medplum, resolves the service's regional hostname to the endpoint. Requests arrive from private VPC addresses, so policies that match `aws:SourceIp` will no longer match them; use `aws:SourceVpc` or `aws:SourceVpce` instead. When using `vpcId`, the VPC must not already have an endpoint with private DNS for the same service.

### rdsInstances

The number of running RDS instances. Use `1` for a single instance, or `2` for a hot failover on standby.

### rdsInstanceType

Optional [AWS RDS Aurora instance type](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Concepts.DBInstanceClass.html). Default value is the CDK default value (t3.medium).

### rdsClusterParameters

Optional [AWS Aurora Postgres parameters](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Reference.ParameterGroups.html).

### rdsSecretsArn

Optional override to provide custom database connection secrets. If `rdsSecretsArn` is provided, then no RDS resources will be instantiated. The secrets at `rdsSecretsArn` must conform to the same secrets format as secrets created by CDK (`host`, `port`, `dbname`, `username`, `password`).

### rdsReaderInstanceType

Optional AWS RDS Aurora instance type for reader instances. Default value is `rdsInstanceType`. See [Upgrade RDS Database](/docs/self-hosting/upgrade-rds-database).

### rdsProxyEnabled

Optional flag to enable [AWS RDS Proxy](https://aws.amazon.com/rds/proxy/). The CDK sets the `database.host` parameter to the proxy endpoint and `database.ssl.require` to `true`, so the server connects through the proxy. If you created either parameter by hand, delete it before you deploy, because the deploy fails when the parameter already exists.

### maxConnections

Number of database connections per API server instance

### cacheNodeType

Optional [Elasticache Node Type](https://docs.aws.amazon.com/AmazonElastiCache/latest/red-ug/CacheNodes.SupportedTypes.html). Default value is `cache.t4g.medium`.

### cacheSecurityGroupId

Optional Elasticache security group ID. By default, a new security group will be provisioned automatically.

### desiredServerCount

The number of running ECS/Fargate instances in steady state. Use `1` when getting started, and increase as necessary or for high availability and scale.

### serverImage

The DockerHub server image to deploy. Use `medplum/medplum-server:4.0` for the most recent version published by the Medplum team. Or use your own repository if you need to deploy a custom instance.

### pinAdditionalContainerImages

Optional flag (default `false`). When `true`, `cdk synth` and `cdk deploy` look up the digest each `additionalContainers` image tag (including `workerServices` overrides) currently points to and deploy `image@sha256:...` instead of the tag. Those containers then keep running the same image until the next `cdk deploy`, even if the tag is pushed again or a task restarts. `serverImage` is left as a tag, because the server is usually deployed by a pipeline that registers its own digest-pinned task definitions; pinning it in CDK would show up as a change in every `cdk diff`. Images in Amazon ECR are resolved with the AWS credentials running CDK, which need `ecr:DescribeImages`; images in other registries must be publicly readable.

### serverMemory

The amount (in MiB) of memory used by the ECS/Fargate instance. For example, 512, 1024, 2048, 4096, etc. See [Task size](#task-size).

### serverCpu

The number of cpu units used by the task. For example, 512, 1024, 2048, 4096, etc. See [Task size](#task-size).

### loadBalancerSecurityGroupId

Optional security group ID for the load balancer. By default, a new security group will be provisioned automatically.

### loadBalancerLoggingEnabled

Boolean flag to [Enable Access Logs to ELB](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/enable-access-logging.html)

### loadBalancerLoggingBucket

The logging bucket that you created before.

### loadBalancerLoggingPrefix

A directory prefix to use for the S3 logs. For example, `elb`.

### clamscanEnabled

Boolean flag to enable [Serverless ClamScan antivirus](https://github.com/awslabs/cdk-serverless-clamscan)

### clamscanLoggingBucket

The logging bucket that you created before.

### clamscanLoggingPrefix

A directory prefix to use for the S3 logs. For example, `clamscan`.

### skipDns

Optional flag to skip all DNS entries. Use this option if you do not use Route 53, or if the Route 53 hosted zone is in a different AWS account.

### hostedZoneName

Optional Route 53 Hosted Zone name for DNS entries. By default, the CDK will use root domain name of the `domainName` setting (for example, if `domainName` is `staging.example.com`, the default hosted zone name is `example.com`).

### fargateAutoScaling

Optional auto-scaling for the server's Fargate tasks. The same setting is also available on each entry in `workerServices`.

When `fargateAutoScaling` is set, Application Auto Scaling manages the task count, and `desiredServerCount` (or a worker service's `desiredCount`) is not written to the CloudFormation template. This prevents deploys from resetting a scaled service back to its configured count. When the service is first created, ECS starts 1 task and auto-scaling raises it to `minCapacity`.

Two kinds of scaling are available, and you can use either or both:

- **CPU target tracking** (`targetUtilizationPercent`) adds or removes tasks to keep average CPU near the target.
- **Scheduled actions** (`schedules`) set the minimum and/or maximum task count at specific times. They're a good fit for predictable traffic, such as business-hours peaks.

Example: a fixed 8 tasks on weekdays and 3 tasks overnight and on weekends, with no metric-based scaling:

```ts
fargateAutoScaling: {
  minCapacity: 3,
  maxCapacity: 8,
  schedules: [
    { id: 'WeekdayUp', schedule: 'cron(0 7 ? * MON-FRI *)', timeZone: 'America/New_York', minCapacity: 8, maxCapacity: 8 },
    { id: 'WeekdayDown', schedule: 'cron(0 22 ? * MON-FRI *)', timeZone: 'America/New_York', minCapacity: 3, maxCapacity: 3 },
  ],
}
```

Example: CPU target tracking only:

```ts
fargateAutoScaling: {
  minCapacity: 2,
  maxCapacity: 10,
  targetUtilizationPercent: 20,
  scaleInCooldown: 300,
  scaleOutCooldown: 60,
}
```

**Fargate Auto Scaling**

| Option                   | Description                                                                                                                                                                                                      |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| minCapacity              | The minimum number of tasks. Must not exceed `maxCapacity`.                                                                                                                                                      |
| maxCapacity              | The maximum number of tasks.                                                                                                                                                                                     |
| targetUtilizationPercent | Optional target for average CPU utilization, as a percentage. If omitted, no CPU scaling policy is created. At least one of `targetUtilizationPercent` or `schedules` is required.                               |
| scaleInCooldown          | Optional time, in seconds, to wait after a CPU-driven scale-in before scaling in again.                                                                                                                          |
| scaleOutCooldown         | Optional time, in seconds, to wait after a CPU-driven scale-out before scaling out again.                                                                                                                        |
| schedules                | Optional list of scheduled actions. Each has a unique `id`, a `schedule` expression (`cron(...)`, `rate(...)`, or `at(...)`), an optional IANA `timeZone` (default UTC), and `minCapacity` and/or `maxCapacity`. |

Things to keep in mind:

- A scheduled action replaces the service's min and max until the next action runs. If the new minimum is above the current task count, ECS adds tasks; if the new maximum is below it, ECS removes tasks. Use `minCapacity` equal to `maxCapacity` for a fixed count.
- Changing the top-level `minCapacity` or `maxCapacity` and deploying applies those values right away, until the next scheduled action runs.
- The Medplum server runs one Node.js process per task, and that process mostly uses a single CPU core. On a task with several vCPUs, average CPU rarely goes far above `100 / vCPUs` percent even when the server is fully loaded. Set `targetUtilizationPercent` with this in mind (for example, around 15–20% on a 4 vCPU task).
- Each task opens its own database connection pool. Make sure `maxCapacity` times the per-task pool size fits within your database's connection limit.
- Removing a task closes its WebSocket connections (for example, Medplum Agents and subscriptions). Clients reconnect, but you may prefer to scale in at quiet times or in smaller steps.

## Task Size

A certain amount of server CPU and memory is required to validate resources on write, and having an underpowered server
instance may result in excessive garbage collection pressure and degraded performance. The recommended server task
configurations are shown below:

|                                            | `serverCpu` | `serverMemory` |
| ------------------------------------------ | ----------- | -------------- |
| Recommended for production                 | 4096        | 8192           |
| Minimum for production                     | 2048        | 4096           |
| Minimum for development or small workloads | 512         | 2048           |

Beyond the recommended instance size for production, the server may not be able to take advantage of additional CPU and
memory resources; instead of increasing these settings further, adding more instances with `desiredServerCount` is the
recommended way to improve performance if the server CPU is a performance bottleneck.

For more information, see the [AWS task size documentation](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters.html#task_size).
