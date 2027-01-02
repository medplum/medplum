// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { TypeName } from './types';

export const ExternalSecretSystems = {
  aws_ssm_parameter_store: 'aws_ssm_parameter_store',
} as const;

export type ExternalSecretSystem = keyof typeof ExternalSecretSystems;
export type ExternalSecretPrimitive = string | boolean | number;
export type ExternalSecretPrimitiveType = 'string' | 'boolean' | 'number';
export type ExternalSecret<T extends ExternalSecretPrimitive = ExternalSecretPrimitive> = {
  system: ExternalSecretSystem;
  key: string;
  type: TypeName<T>;
};
export type ValueOrExternalSecret<T extends ExternalSecretPrimitive> = T | ExternalSecret<T>;
export type StringMap = { [key: string]: string };

export interface MedplumSourceFargateAutoScalingConfig {
  minCapacity: ValueOrExternalSecret<number>;
  maxCapacity: ValueOrExternalSecret<number>;
  targetUtilizationPercent?: ValueOrExternalSecret<number>;
  scaleInCooldown?: ValueOrExternalSecret<number>;
  scaleOutCooldown?: ValueOrExternalSecret<number>;
  schedules?: {
    id: ValueOrExternalSecret<string>;
    schedule: ValueOrExternalSecret<string>;
    timeZone?: ValueOrExternalSecret<string>;
    minCapacity?: ValueOrExternalSecret<number>;
    maxCapacity?: ValueOrExternalSecret<number>;
  }[];
}

export interface MedplumFargateAutoScalingConfig {
  minCapacity: number;
  maxCapacity: number;
  /** Target average CPU utilization. If omitted, no CPU scaling policy is created. */
  targetUtilizationPercent?: number;
  scaleInCooldown?: number;
  scaleOutCooldown?: number;
  /** Scheduled actions that set the min and/or max capacity at a given time. */
  schedules?: {
    id: string;
    /** Application Auto Scaling schedule expression, e.g. `cron(0 7 ? * MON-FRI *)`. */
    schedule: string;
    /** IANA time zone for the schedule, e.g. `America/New_York`. Defaults to UTC. */
    timeZone?: string;
    minCapacity?: number;
    maxCapacity?: number;
  }[];
}

export interface MedplumSourceInfraConfig {
  name: ValueOrExternalSecret<string>;
  stackName: ValueOrExternalSecret<string>;
  accountNumber: ValueOrExternalSecret<string>;
  region: string;
  domainName: ValueOrExternalSecret<string>;
  vpcId: ValueOrExternalSecret<string>;
  apiPort: ValueOrExternalSecret<number>;
  apiDomainName: ValueOrExternalSecret<string>;
  apiSslCertArn: ValueOrExternalSecret<string>;
  apiInternetFacing?: ValueOrExternalSecret<boolean>;
  apiWafIpSetArn: ValueOrExternalSecret<string>;
  appDomainName: ValueOrExternalSecret<string>;
  appSslCertArn: ValueOrExternalSecret<string>;
  appApiProxy?: ValueOrExternalSecret<boolean>;
  appWafIpSetArn: ValueOrExternalSecret<string>;
  appLoggingBucket?: ValueOrExternalSecret<string>;
  appLoggingPrefix?: ValueOrExternalSecret<string>;
  storageBucketName: ValueOrExternalSecret<string>;
  storageDomainName: ValueOrExternalSecret<string>;
  storageSslCertArn: ValueOrExternalSecret<string>;
  mtlsDomainName?: ValueOrExternalSecret<string>;
  mtlsSslCertArn?: ValueOrExternalSecret<string>;
  mtlsInternetFacing?: ValueOrExternalSecret<boolean>;
  mtlsWafIpSetArn?: ValueOrExternalSecret<string>;
  signingKeyId: ValueOrExternalSecret<string>;
  storagePublicKey: ValueOrExternalSecret<string>;
  storageWafIpSetArn: ValueOrExternalSecret<string>;
  storageLoggingBucket?: ValueOrExternalSecret<string>;
  storageLoggingPrefix?: ValueOrExternalSecret<string>;
  baseUrl: ValueOrExternalSecret<string>;
  maxAzs: ValueOrExternalSecret<number>;
  /** Route S3 traffic from private subnets through a VPC gateway endpoint instead of NAT gateways. */
  s3GatewayEndpointEnabled?: ValueOrExternalSecret<boolean>;
  /** AWS service names (e.g. `logs`, `s3tables`) to reach from private subnets through VPC interface endpoints with private DNS. */
  vpcInterfaceEndpoints?: ValueOrExternalSecret<string>[];
  rdsInstances: ValueOrExternalSecret<number>;
  rdsInstanceType: ValueOrExternalSecret<string>;
  rdsInstanceVersion?: ValueOrExternalSecret<string>;
  rdsSecretsArn?: ValueOrExternalSecret<string>;
  rdsReaderInstanceType?: ValueOrExternalSecret<string>;
  rdsProxyEnabled?: ValueOrExternalSecret<boolean>;
  rdsClusterParameters?: StringMap;
  rdsForceRetain?: ValueOrExternalSecret<boolean>;
  rdsAutoMinorVersionUpgrade?: ValueOrExternalSecret<boolean>;
  cacheNodeType?: ValueOrExternalSecret<string>;
  cacheSecurityGroupId?: ValueOrExternalSecret<string>;
  cacheEngine?: ValueOrExternalSecret<string>;
  cacheEngineVersion?: ValueOrExternalSecret<string>;
  cacheRedis?: {
    nodeType?: ValueOrExternalSecret<string>;
    securityGroupId?: ValueOrExternalSecret<string>;
    engine?: ValueOrExternalSecret<string>;
    engineVersion?: ValueOrExternalSecret<string>;
  };
  rateLimitRedis?: {
    nodeType?: ValueOrExternalSecret<string>;
    securityGroupId?: ValueOrExternalSecret<string>;
    engine?: ValueOrExternalSecret<string>;
    engineVersion?: ValueOrExternalSecret<string>;
  };
  pubSubRedis?: {
    nodeType?: ValueOrExternalSecret<string>;
    securityGroupId?: ValueOrExternalSecret<string>;
    engine?: ValueOrExternalSecret<string>;
    engineVersion?: ValueOrExternalSecret<string>;
  };
  backgroundJobsRedis?: {
    nodeType?: ValueOrExternalSecret<string>;
    securityGroupId?: ValueOrExternalSecret<string>;
    engine?: ValueOrExternalSecret<string>;
    engineVersion?: ValueOrExternalSecret<string>;
  };
  desiredServerCount: ValueOrExternalSecret<number>;
  serverImage: ValueOrExternalSecret<string>;
  serverMemory: ValueOrExternalSecret<number>;
  serverCpu: ValueOrExternalSecret<number>;
  loadBalancerSecurityGroupId?: ValueOrExternalSecret<string>;
  loadBalancerLoggingBucket?: ValueOrExternalSecret<string>;
  loadBalancerLoggingPrefix?: ValueOrExternalSecret<string>;
  loadBalancerAlgorithm?: ValueOrExternalSecret<'round_robin' | 'least_outstanding_requests' | 'weighted_random'>;
  /** ELB security policy for the HTTPS listeners, e.g. `ELBSecurityPolicy-TLS13-1-2-PQ-2025-09`. Defaults to `ELBSecurityPolicy-TLS13-1-2-2021-06`. */
  loadBalancerSslPolicy?: ValueOrExternalSecret<string>;
  guardDutyMalwareProtectionEnabled?: ValueOrExternalSecret<boolean>;
  /** With guardDutyMalwareProtectionEnabled, scan only via Binary $scan, and only block Binaries with threats found. */
  guardDutyMalwareProtectionOnDemandOnly?: ValueOrExternalSecret<boolean>;
  /** Allow the server to invoke any model on AWS Bedrock, for projects whose AI provider is Bedrock. */
  bedrockEnabled?: ValueOrExternalSecret<boolean>;
  /** Delete bot inputs written by the server's `storeBotInput` setting (`bot/` prefix) after this many days. */
  storageBotInputExpirationDays?: ValueOrExternalSecret<number>;
  /** @deprecated Use guardDutyMalwareProtectionEnabled instead */
  clamscanEnabled?: ValueOrExternalSecret<boolean>;
  /** @deprecated Use guardDutyMalwareProtectionEnabled instead */
  clamscanLoggingBucket?: ValueOrExternalSecret<string>;
  /** @deprecated Use guardDutyMalwareProtectionEnabled instead */
  clamscanLoggingPrefix?: ValueOrExternalSecret<string>;
  skipDns?: ValueOrExternalSecret<boolean>;
  hostedZoneName?: ValueOrExternalSecret<string>;
  wafLogGroupName?: ValueOrExternalSecret<string>;
  wafLogGroupCreate?: ValueOrExternalSecret<boolean>;
  /** AWS managed rule groups to switch from count to block on every WAF, e.g. `AWSManagedRulesAmazonIpReputationList`. */
  wafBlockRules?: ValueOrExternalSecret<string>[];
  /** IP addresses or CIDR ranges to block on every WAF. */
  wafBlockedIpAddresses?: ValueOrExternalSecret<string>[];
  /** Log only blocked requests and requests with one of these WAF labels, e.g. `awswaf:managed:aws:anonymous-ip-list:AnonymousIPList`. */
  wafLogFilterLabels?: ValueOrExternalSecret<string>[];
  additionalContainers?: {
    name: ValueOrExternalSecret<string>;
    image: ValueOrExternalSecret<string>;
    cpu?: ValueOrExternalSecret<number>;
    memory?: ValueOrExternalSecret<number>;
    essential?: ValueOrExternalSecret<boolean>;
    command?: ValueOrExternalSecret<string>[];
    environment?: {
      [key: string]: ValueOrExternalSecret<string>;
    };
  }[];
  containerRegistryCredentialsSecretArn?: ValueOrExternalSecret<string>;
  /** Resolve each additional container image tag to its current digest at synth time, so tasks only change on deploy. */
  pinAdditionalContainerImages?: ValueOrExternalSecret<boolean>;
  containerInsightsV2?: ValueOrExternalSecret<'enabled' | 'disabled' | 'enhanced'>;
  cloudTrailAlarms?: {
    logGroupName: ValueOrExternalSecret<string>;
    logGroupCreate?: ValueOrExternalSecret<boolean>;
    snsTopicArn?: ValueOrExternalSecret<string>;
    snsTopicName?: ValueOrExternalSecret<string>;
  };
  fargateAutoScaling?: MedplumSourceFargateAutoScalingConfig;
  environment?: StringMap;
  workers?: {
    enabled?: string[];
    bullmq?: Record<string, unknown>;
  };
  workerServices?: {
    id: ValueOrExternalSecret<string>;
    serverImage?: ValueOrExternalSecret<string>;
    serverMemory?: ValueOrExternalSecret<number>;
    serverCpu?: ValueOrExternalSecret<number>;
    desiredCount: ValueOrExternalSecret<number>;
    environment?: StringMap;
    workers?: {
      enabled?: string[];
      bullmq?: Record<string, unknown>;
    };
    fargateAutoScaling?: MedplumSourceFargateAutoScalingConfig;
    additionalContainers?: {
      name: ValueOrExternalSecret<string>;
      image: ValueOrExternalSecret<string>;
      cpu?: ValueOrExternalSecret<number>;
      memory?: ValueOrExternalSecret<number>;
      essential?: ValueOrExternalSecret<boolean>;
      command?: ValueOrExternalSecret<string>[];
      environment?: {
        [key: string]: ValueOrExternalSecret<string>;
      };
    }[];
  }[];

  rdsIdsMajorVersionSuffix?: ValueOrExternalSecret<boolean>;
  rdsPersistentParameterGroups?: ValueOrExternalSecret<boolean>;

  fireLens?: {
    enabled: true;
    logDriverConfig?: {
      options?: {
        [key: string]: ValueOrExternalSecret<string>;
      };
      secretOptions?: {
        [key: string]: ValueOrExternalSecret<string>;
      };
    };
    logRouterConfig: {
      type: 'fluentbit' | 'fluentd';
      options?: Record<string, unknown>;
    };
    environment?: {
      [key: string]: ValueOrExternalSecret<string>;
    };
  };
}

export interface MedplumInfraConfig {
  name: string;
  stackName: string;
  accountNumber: string;
  region: string;
  domainName: string;
  vpcId: string;
  apiPort: number;
  apiDomainName: string;
  apiSslCertArn: string;
  apiInternetFacing?: boolean;
  apiWafIpSetArn?: string;
  appDomainName: string;
  appSslCertArn: string;
  appApiProxy?: boolean;
  appWafIpSetArn?: string;
  appLoggingBucket?: string;
  appLoggingPrefix?: string;
  storageBucketName: string;
  storageDomainName: string;
  storageSslCertArn: string;
  signingKeyId: string;
  storagePublicKey: string;
  storageWafIpSetArn?: string;
  storageLoggingBucket?: string;
  storageLoggingPrefix?: string;
  mtlsDomainName?: string;
  mtlsSslCertArn?: string;
  mtlsInternetFacing?: boolean;
  mtlsWafIpSetArn?: string;
  baseUrl: string;
  maxAzs: number;
  /** Route S3 traffic from private subnets through a VPC gateway endpoint instead of NAT gateways. */
  s3GatewayEndpointEnabled?: boolean;
  /** AWS service names (e.g. `logs`, `s3tables`) to reach from private subnets through VPC interface endpoints with private DNS. */
  vpcInterfaceEndpoints?: string[];
  rdsInstances: number;
  rdsInstanceType: string;
  rdsInstanceVersion?: string;
  rdsClusterParameters?: StringMap;
  rdsAutoMinorVersionUpgrade?: boolean;
  rdsSecretsArn?: string;
  rdsReaderInstanceType?: string;
  rdsProxyEnabled?: boolean;
  rdsForceRetain?: boolean;
  cacheNodeType?: string;
  cacheSecurityGroupId?: string;
  cacheEngine?: string;
  cacheEngineVersion?: string;
  cacheRedis?: {
    nodeType?: string;
    securityGroupId?: string;
    engine?: string;
    engineVersion?: string;
  };
  rateLimitRedis?: {
    nodeType?: string;
    securityGroupId?: string;
    engine?: string;
    engineVersion?: string;
  };
  pubSubRedis?: {
    nodeType?: string;
    securityGroupId?: string;
    engine?: string;
    engineVersion?: string;
  };
  backgroundJobsRedis?: {
    nodeType?: string;
    securityGroupId?: string;
    engine?: string;
    engineVersion?: string;
  };
  desiredServerCount: number;
  serverImage: string;
  serverMemory: number;
  serverCpu: number;
  loadBalancerSecurityGroupId?: string;
  loadBalancerLoggingBucket?: string;
  loadBalancerLoggingPrefix?: string;
  loadBalancerAlgorithm?: 'round_robin' | 'least_outstanding_requests' | 'weighted_random';
  /** ELB security policy for the HTTPS listeners, e.g. `ELBSecurityPolicy-TLS13-1-2-PQ-2025-09`. Defaults to `ELBSecurityPolicy-TLS13-1-2-2021-06`. */
  loadBalancerSslPolicy?: string;
  guardDutyMalwareProtectionEnabled?: boolean;
  /** With guardDutyMalwareProtectionEnabled, scan only via Binary $scan, and only block Binaries with threats found. */
  guardDutyMalwareProtectionOnDemandOnly?: boolean;
  /** Allow the server to invoke any model on AWS Bedrock, for projects whose AI provider is Bedrock. */
  bedrockEnabled?: boolean;
  /** Delete bot inputs written by the server's `storeBotInput` setting (`bot/` prefix) after this many days. */
  storageBotInputExpirationDays?: number;
  /** @deprecated Use guardDutyMalwareProtectionEnabled instead */
  clamscanEnabled: boolean;
  /** @deprecated Use guardDutyMalwareProtectionEnabled instead */
  clamscanLoggingBucket: string;
  /** @deprecated Use guardDutyMalwareProtectionEnabled instead */
  clamscanLoggingPrefix: string;
  skipDns?: boolean;
  hostedZoneName?: string;
  wafLogGroupName?: string;
  wafLogGroupCreate?: boolean;
  wafBlockRules?: string[];
  wafBlockedIpAddresses?: string[];
  wafLogFilterLabels?: string[];
  blockedEmailDomains?: string;
  additionalContainers?: {
    name: string;
    image: string;
    cpu?: number;
    memory?: number;
    essential?: boolean;
    command?: string[];
    environment?: {
      [key: string]: string;
    };
  }[];
  containerRegistryCredentialsSecretArn?: string;
  /** Resolve each additional container image tag to its current digest at synth time, so tasks only change on deploy. */
  pinAdditionalContainerImages?: boolean;
  containerInsightsV2?: 'enabled' | 'disabled' | 'enhanced';
  cloudTrailAlarms?: {
    logGroupName: string;
    logGroupCreate?: boolean;
    snsTopicArn?: string;
    snsTopicName?: string;
  };
  fargateAutoScaling?: MedplumFargateAutoScalingConfig;
  environment?: StringMap;
  workers?: {
    enabled?: string[];
    bullmq?: Record<string, unknown>;
  };
  workerServices?: {
    id: string;
    serverImage?: string;
    serverMemory?: number;
    serverCpu?: number;
    desiredCount: number;
    environment?: StringMap;
    workers?: {
      enabled?: string[];
      bullmq?: Record<string, unknown>;
    };
    fargateAutoScaling?: MedplumFargateAutoScalingConfig;
    additionalContainers?: {
      name: string;
      image: string;
      cpu?: number;
      memory?: number;
      essential?: boolean;
      command?: string[];
      environment?: {
        [key: string]: string;
      };
    }[];
  }[];

  rdsIdsMajorVersionSuffix?: boolean;
  rdsPersistentParameterGroups?: boolean;

  fireLens?: {
    enabled: true;
    logDriverConfig?: {
      options?: {
        [key: string]: string;
      };
      secretOptions?: {
        [key: string]: string;
      };
    };
    logRouterConfig: {
      type: 'fluentbit' | 'fluentd';
      options?: Record<string, unknown>;
    };
    environment?: {
      [key: string]: string;
    };
  };
}
