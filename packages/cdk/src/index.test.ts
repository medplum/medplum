// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumSourceInfraConfig } from '@medplum/core';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { unlink, writeFile } from 'fs/promises';
import { resolve } from 'path';
import { normalizeInfraConfig } from './config';
import { main, MedplumStack } from './index';

const scanStatusTag = 's3:ExistingObjectTag/GuardDutyMalwareScanStatus';

async function writeConfig(filename: string, config: any): Promise<string> {
  const resolvedPath = resolve(filename);
  await writeFile(resolvedPath, JSON.stringify(config, null, 2), { encoding: 'utf-8' });
  return resolvedPath;
}

// Clamscan creates its own VPC with an S3 gateway endpoint, so match the BackEnd VPC's by logical ID.
function backEndS3GatewayEndpoints(template: Template): Record<string, unknown>[] {
  return Object.entries(template.findResources('AWS::EC2::VPCEndpoint'))
    .filter(([id]) => id.startsWith('BackEndVPCS3GatewayEndpoint'))
    .map(([, resource]) => resource.Properties);
}

describe('Infra', () => {
  const baseConfig = {
    name: 'unittest',
    accountNumber: '647991932601',
    region: 'us-east-1',
    domainName: 'medplum.com',
    apiPort: 8103,
    apiDomainName: 'api.medplum.com',
    apiSslCertArn: 'arn:aws:acm:us-east-1:647991932601:certificate/08bf1daf-3a2b-4cbe-91a0-739b4364a1ec',
    appDomainName: 'app.medplum.com',
    appSslCertArn: 'arn:aws:acm:us-east-1:647991932601:certificate/fd21b628-b2c0-4a5d-b4f5-b5c9a6d63b1a',
    storageBucketName: 'medplum-storage',
    storageDomainName: 'storage.medplum.com',
    storageSslCertArn: 'arn:aws:acm:us-east-1:647991932601:certificate/19d85245-0a1d-4bf5-9789-23082b1a15fc',
    storagePublicKey: '-----BEGIN PUBLIC KEY-----\n-----END PUBLIC KEY-----',
    maxAzs: 2,
    rdsInstances: 1,
    desiredServerCount: 1,
    serverImage: 'medplum/medplum-server:staging',
    serverMemory: 512,
    serverCpu: 256,
    loadBalancerLoggingEnabled: true,
    loadBalancerLoggingBucket: 'medplum-logs-us-east-1',
    loadBalancerLoggingPrefix: 'elb',
    clamscanEnabled: true,
    clamscanLoggingBucket: 'medplum-logs-us-east-1',
    clamscanLoggingPrefix: 'clamscan',
  };

  beforeEach(() => {
    console.log = vi.fn();
  });

  test('Missing config', async () => {
    expect(() => main()).not.toThrow();
  });

  test('Synth stack', async () => {
    const filename = await writeConfig('./medplum.test.config.json', {
      ...baseConfig,
      stackName: 'MedplumUnitTestStack',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Multi region stack', async () => {
    const filename = await writeConfig('./medplum.multiregion.config.json', {
      ...baseConfig,
      name: 'multiregion',
      stackName: 'MedplumMultiRegionStack',
      region: 'ap-southeast-1',
      domainName: 'ap-southeast-1.medplum.com',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('ECR image', async () => {
    const filename = await writeConfig('./medplum.customvpc.config.json', {
      ...baseConfig,
      name: 'customvpc',
      stackName: 'MedplumCustomVpcStack',
      serverImage: '647991932601.dkr.ecr.us-east-1.amazonaws.com/medplum-server:staging',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('ECR image pinned by digest', async () => {
    const digest = 'sha256:a3ed4dd54a141f1068831a8a1c6144db1d07261204d39afd1b14be883ff00501';
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumEcrDigestStack',
      additionalContainers: [
        {
          name: 'otel-collector',
          image: `647991932601.dkr.ecr.us-east-1.amazonaws.com/medplum/otel-collector@${digest}`,
        },
      ],
    } as unknown as MedplumSourceInfraConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    expect(JSON.stringify(template.toJSON())).toContain(`/medplum/otel-collector@${digest}`);
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: Match.arrayWith(['ecr:BatchGetImage']),
            Resource: 'arn:aws:ecr:us-east-1:647991932601:repository/medplum/otel-collector',
          }),
        ]),
      }),
    });
  });

  test('Custom VPC', async () => {
    // Create a temp config file
    const filename = await writeConfig('./medplum.customvpc.config.json', {
      ...baseConfig,
      name: 'customvpc',
      stackName: 'MedplumCustomVpcStack',
      vpcId: 'vpc-0fc3a4d0600000000',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Custom RDS instance type', async () => {
    const filename = await writeConfig('./medplum.customRdsInstanceType.config.json', {
      ...baseConfig,
      name: 'customRdsInstanceType',
      stackName: 'MedplumCustomRdsInstanceTypeStack',
      rdsInstanceType: 't3.micro',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Custom RDS secrets', async () => {
    const filename = await writeConfig('./medplum.customRdsSecrets.config.json', {
      ...baseConfig,
      name: 'customRdsSecrets',
      stackName: 'MedplumCustomRdsSecretsStack',
      rdsSecretsArn: 'arn:aws:secretsmanager:s-east-1:647991932601:secret:SecretName-6RandomCharacters',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Skip DNS', async () => {
    const filename = await writeConfig('./medplum.skipDns.config.json', {
      ...baseConfig,
      name: 'skipDns',
      stackName: 'MedplumSkipDnsStack',
      skipDns: true,
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Add DataDog container', async () => {
    const filename = await writeConfig('./medplum.datadog.config.json', {
      ...baseConfig,
      name: 'datadog',
      stackName: 'MedplumDataDogStack',
      additionalContainers: [
        {
          name: 'datadog-agent',
          image: 'datadog/agent:latest',
          environment: {
            DD_SITE: 'datadoghq.com',
            DD_API_KEY: 'YOUR_DATADOG_API_KEY',
          },
        },
      ],
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('API in private subnet', async () => {
    const filename = await writeConfig('./medplum.test.config.json', {
      ...baseConfig,
      stackName: 'MedplumUnitTestStack',
      apiInternetFacing: false,
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Disable app-api proxy', async () => {
    const filename = await writeConfig('./medplum.test.config.json', {
      ...baseConfig,
      stackName: 'MedplumUnitTestStack',
      appApiProxy: false,
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Custom cacheNodeType', async () => {
    const filename = await writeConfig('./medplum.cacheNodeType.config.json', {
      ...baseConfig,
      stackName: 'MedplumCacheNodeTypeStack',
      cacheNodeType: 'cache.m4.2xlarge',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('RDS reader instance', async () => {
    const filename = await writeConfig('./medplum.reader.config.json', {
      ...baseConfig,
      stackName: 'MedplumReaderStack',
      rdsInstances: 2,
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('RDS proxy', async () => {
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumRdsProxyStack',
      rdsProxyEnabled: true,
    } as unknown as MedplumSourceInfraConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    // The server reads these parameters and connects through the proxy
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: Match.stringLikeRegexp('/database\\.host$'),
      Value: { 'Fn::GetAtt': [Match.stringLikeRegexp('DatabaseProxy'), 'Endpoint'] },
    });
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: Match.stringLikeRegexp('/database\\.ssl\\.require$'),
      Value: 'true',
    });
  });

  test('Existing signing key', async () => {
    const filename = await writeConfig('./medplum.signingKey.config.json', {
      ...baseConfig,
      name: 'signingKey',
      stackName: 'MedplumSigningKeyStack',
      signingKeyId: 'K1234',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('CloudTrail alarms', async () => {
    const filename = await writeConfig('./medplum.cloudtrail.config.json', {
      ...baseConfig,
      name: 'cloudtrail',
      stackName: 'MedplumCloudTrailStack',
      cloudTrailAlarms: {
        logGroupName: 'cloudtrail-logs',
        logGroupCreate: true,
        snsTopicName: 'cloudtrail-alarms',
      },
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Override hosted zone name', async () => {
    const filename = await writeConfig('./medplum.hostedzone.config.json', {
      ...baseConfig,
      name: 'cloudtrail',
      stackName: 'MedplumHostedZoneStack',
      domainName: 'foo.medplum.com',
      hostedDomainName: 'foo.medplum.com',
      apiDomainName: 'api.foo.medplum.com',
      appDomainName: 'app.foo.medplum.com',
      storageDomainName: 'storage.foo.medplum.com',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Autoscaling', async () => {
    const filename = await writeConfig('./medplum.autoscaling.config.json', {
      ...baseConfig,
      name: 'autoscaling',
      stackName: 'MedplumAutoscalingTestStack',
      fargateAutoScaling: {
        minCapacity: 1,
        maxCapacity: 10,
        targetUtilizationPercent: 50,
        scaleInCooldown: 60,
        scaleOutCooldown: 60,
      },
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Scheduled autoscaling omits desiredCount and creates scheduled actions', async () => {
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumScheduledAutoscalingStack',
      fargateAutoScaling: {
        minCapacity: 2,
        maxCapacity: 4,
        schedules: [
          {
            id: 'WeekdayUp',
            schedule: 'cron(0 7 ? * MON-FRI *)',
            timeZone: 'America/New_York',
            minCapacity: 4,
            maxCapacity: 4,
          },
          { id: 'WeekdayDown', schedule: 'cron(0 22 ? * MON-FRI *)', minCapacity: 2, maxCapacity: 2 },
        ],
      },
      workerServices: [
        { id: 'Fixed', desiredCount: 3 },
        {
          id: 'Scaled',
          desiredCount: 3,
          fargateAutoScaling: { minCapacity: 1, maxCapacity: 5, targetUtilizationPercent: 20 },
        },
      ],
    } as unknown as MedplumSourceInfraConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    const desiredCounts = Object.fromEntries(
      Object.entries(template.findResources('AWS::ECS::Service')).map(([id, r]) => [
        id.replace(/^BackEnd/, '').replace(/FargateService.*$/, ''),
        r.Properties.DesiredCount,
      ])
    );
    expect(desiredCounts).toStrictEqual({ '': undefined, FixedWorker: 3, ScaledWorker: undefined });

    template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', {
      MinCapacity: 2,
      MaxCapacity: 4,
      ScheduledActions: [
        {
          ScheduledActionName: 'WeekdayUp',
          Schedule: 'cron(0 7 ? * MON-FRI *)',
          Timezone: 'America/New_York',
          ScalableTargetAction: { MinCapacity: 4, MaxCapacity: 4 },
        },
        {
          ScheduledActionName: 'WeekdayDown',
          Schedule: 'cron(0 22 ? * MON-FRI *)',
          ScalableTargetAction: { MinCapacity: 2, MaxCapacity: 2 },
        },
      ],
    });
    // Only the worker has a CPU policy; the primary is schedule-only
    template.resourceCountIs('AWS::ApplicationAutoScaling::ScalingPolicy', 1);
    template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalingPolicy', {
      TargetTrackingScalingPolicyConfiguration: Match.objectLike({ TargetValue: 20 }),
    });
  });

  test.each([
    [
      { minCapacity: 5, maxCapacity: 2, targetUtilizationPercent: 50 },
      'minCapacity (5) must not exceed maxCapacity (2)',
    ],
    [{ minCapacity: 1, maxCapacity: 2 }, 'must specify targetUtilizationPercent, schedules, or both'],
    [
      {
        minCapacity: 1,
        maxCapacity: 2,
        schedules: [
          { id: 'A', schedule: 'cron(0 7 * * ? *)', minCapacity: 2 },
          { id: 'A', schedule: 'cron(0 8 * * ? *)', minCapacity: 1 },
        ],
      },
      "duplicate schedule id 'A'",
    ],
    [
      {
        minCapacity: 1,
        maxCapacity: 2,
        schedules: [{ id: 'A', schedule: 'cron(0 7 * * ? *)', minCapacity: 3, maxCapacity: 2 }],
      },
      "schedule 'A' minCapacity must not exceed maxCapacity",
    ],
  ])('Invalid fargateAutoScaling %j', async (fargateAutoScaling, message) => {
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumInvalidAutoscalingStack',
      fargateAutoScaling,
    } as unknown as MedplumSourceInfraConfig);
    expect(() => new MedplumStack(new App(), config)).toThrow(message);
  });

  test('Custom security groups', async () => {
    const filename = await writeConfig('./medplum.custom-security-groups.config.json', {
      ...baseConfig,
      name: 'custom-security-groups',
      stackName: 'MedplumCustomSecurityGroupsStack',
      cacheSecurityGroupId: 'sg-0fc3',
      loadBalancerSecurityGroupId: 'sg-0fc4',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('IP Set rules', async () => {
    const filename = await writeConfig('./medplum.ipset.config.json', {
      ...baseConfig,
      name: 'ipset',
      stackName: 'MedplumIpSetStack',
      apiWafIpSetArn: 'arn:aws:wafv2:us-east-1:647991932601:ipset/MedplumIpSet',
      appWafIpSetArn: 'arn:aws:wafv2:us-east-1:647991932601:ipset/MedplumIpSet',
      storageWafIpSetArn: 'arn:aws:wafv2:us-east-1:647991932601:ipset/MedplumIpSet',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('rdsPersistentParameterGroups', async () => {
    const filename = await writeConfig('./medplum.pgpersistentparams.config.json', {
      ...baseConfig,
      stackName: 'MedplumPGStep1Stack',
      rdsPersistentParameterGroups: true,
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('rdsIdsMajorVersionSuffix without rdsPersistentParameterGroups fails', async () => {
    const config: MedplumSourceInfraConfig = {
      ...baseConfig,
      stackName: 'MedplumPGStep1Stack',
      rdsIdsMajorVersionSuffix: true,
      vpcId: '',
      apiWafIpSetArn: '',
      appWafIpSetArn: '',
      signingKeyId: '',
      storageWafIpSetArn: '',
      baseUrl: '',
      rdsInstanceType: '',
    };
    const app = new App();
    const normalizedConifg = await normalizeInfraConfig(config);
    expect(() => new MedplumStack(app, normalizedConifg)).toThrow(
      'rdsPersistentParameterGroups must be true when rdsIdsMajorVersionSuffix is true'
    );
  });

  test('rdsPersistentParameterGroups and rdsIdsMajorVersionSuffix', async () => {
    const filename = await writeConfig('./medplum.PersistentAndIds.config.json', {
      ...baseConfig,
      stackName: 'MedplumPGStep1Stack',
      rdsPersistentParameterGroups: true,
      rdsIdsMajorVersionSuffix: true,
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Create WAF logging group', async () => {
    const filename = await writeConfig('./medplum.createWafLogGroup.config.json', {
      ...baseConfig,
      name: 'createWafLogGroup',
      stackName: 'MedplumCreateWafLogGroupStack',
      wafLogGroupName: 'waf-logs',
      wafLogGroupCreate: true,
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Use existing WAF logging group', async () => {
    const filename = await writeConfig('./medplum.existingWafLogGroup.config.json', {
      ...baseConfig,
      name: 'existingWafLogGroup',
      stackName: 'MedplumExistingWafLogGroupStack',
      wafLogGroupName: 'waf-logs',
      wafLogGroupCreate: true,
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Use FireLens and Datadog', async () => {
    const filename = await writeConfig('./medplum.fireLens.config.json', {
      ...baseConfig,
      name: 'fireLens',
      stackName: 'MedplumFireLensGroupStack',
      fireLens: {
        enabled: true,
        logDriverConfig: {
          Name: 'datadog',
          Host: 'http-intake.logs.datadoghq.com',
          TLS: 'on',
          compress: 'gzip',
          apikey: 'YOUR_DATADOG_API_KEY',
          dd_service: 'my-fargate-app',
          dd_source: 'nginx',
          dd_tags: 'environment:dev,project:firelens-example',
          provider: 'ecs',
        },
        logRouterConfig: {
          type: 'fluentbit',
          options: {
            enableECSLogMetadata: true,
          },
        },
      },
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Use containerInsightsV2', async () => {
    const filename = await writeConfig('./medplum.containerInsightsV2.config.json', {
      ...baseConfig,
      name: 'containerInsightsV2',
      stackName: 'MedplumContainerInsightsV2Stack',
      containerInsightsV2: 'enhanced',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Purpose-specific Redis clusters', async () => {
    const filename = await writeConfig('./medplum.purposeRedis.config.json', {
      ...baseConfig,
      stackName: 'MedplumPurposeRedisStack',
      cacheRedis: { nodeType: 'cache.r6g.large' },
      rateLimitRedis: { nodeType: 'cache.t3.small' },
      pubSubRedis: {},
      backgroundJobsRedis: { securityGroupId: 'sg-1234' },
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Workers config', async () => {
    const filename = await writeConfig('./medplum.workers.config.json', {
      ...baseConfig,
      name: 'workers',
      stackName: 'MedplumWorkersStack',
      workers: {
        enabled: ['subscription', 'cron'],
        bullmq: { subscription: { concurrency: 50 } },
      },
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Workers config enabled only', async () => {
    const filename = await writeConfig('./medplum.workersEnabledOnly.config.json', {
      ...baseConfig,
      name: 'workersEnabledOnly',
      stackName: 'MedplumWorkersEnabledOnlyStack',
      workers: {
        enabled: ['subscription'],
      },
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Additional service - worker', async () => {
    const filename = await writeConfig('./medplum.additionalService.config.json', {
      ...baseConfig,
      name: 'worker',
      stackName: 'MedplumWorkerStack',
      workerServices: [
        {
          id: 'Worker',
          desiredCount: 2,
          environment: {
            MEDPLUM_WORKERS_ENABLED: '["subscription","cron"]',
            MEDPLUM_DATABASE_MAX_CONNECTIONS: '10',
          },
        },
      ],
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Additional service with auto-scaling', async () => {
    const filename = await writeConfig('./medplum.additionalServiceAutoScaling.config.json', {
      ...baseConfig,
      name: 'workerAutoScaling',
      stackName: 'MedplumWorkerAutoScalingStack',
      workerServices: [
        {
          id: 'Worker',
          desiredCount: 1,
          serverMemory: 1024,
          serverCpu: 512,
          fargateAutoScaling: {
            minCapacity: 1,
            maxCapacity: 5,
            targetUtilizationPercent: 70,
            scaleInCooldown: 60,
            scaleOutCooldown: 60,
          },
        },
      ],
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Multiple additional services', async () => {
    const filename = await writeConfig('./medplum.multipleAdditionalServices.config.json', {
      ...baseConfig,
      name: 'multiService',
      stackName: 'MedplumMultiServiceStack',
      workerServices: [
        {
          id: 'SubscriptionWorker',
          desiredCount: 2,
          environment: {
            MEDPLUM_WORKERS_ENABLED: '["subscription"]',
          },
        },
        {
          id: 'CronWorker',
          desiredCount: 1,
          environment: {
            MEDPLUM_WORKERS_ENABLED: '["cron"]',
          },
        },
      ],
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Use containerRegistryCredentialsSecretArn', async () => {
    const filename = await writeConfig('./medplum.containerRegistryCredentialsSecretArn.config.json', {
      ...baseConfig,
      name: 'containerRegistryCredentialsSecretArn',
      stackName: 'MedplumContainerRegistryCredentialsSecretArnStack',
      containerRegistryCredentialsSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789:secret:TestCredentials-sHDBJc',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Load balancer algorithm', async () => {
    const filename = await writeConfig('./medplum.lb-algorithm.config.json', {
      ...baseConfig,
      name: 'lb-algorithm',
      stackName: 'MedplumLoadBalancerAlgorithmStack',
      loadBalancerAlgorithm: 'least_outstanding_requests',
      mtlsDomainName: 'mtls.medplum.com',
      mtlsSslCertArn: 'arn:aws:acm:us-east-1:647991932601:certificate/19d85245-0a1d-4bf5-9789-23082b1a15fc',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Invalid load balancer algorithm', async () => {
    const filename = await writeConfig('./medplum.lb-algorithm-invalid.config.json', {
      ...baseConfig,
      name: 'lb-algorithm-invalid',
      stackName: 'MedplumLoadBalancerAlgorithmInvalidStack',
      loadBalancerAlgorithm: 'bogus_algorithm',
    });

    await expect(main({ config: filename })).rejects.toThrow(/loadBalancerAlgorithm/);
    await unlink(filename);
  });

  test('mTLS', async () => {
    const filename = await writeConfig('./medplum.mtls.config.json', {
      ...baseConfig,
      name: 'mtls',
      stackName: 'MedplumMtlsStack',
      mtlsDomainName: 'mtls.medplum.com',
      mtlsSslCertArn: 'arn:aws:acm:us-east-1:647991932601:certificate/19d85245-0a1d-4bf5-9789-23082b1a15fc',
      mtlsInternetFacing: true,
      mtlsWafIpSetArn: 'arn:aws:wafv2:us-east-1:647991932601:ipset/MedplumMtlsIpSet',
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('GuardDuty', async () => {
    const filename = await writeConfig('./medplum.guardduty.config.json', {
      ...baseConfig,
      name: 'guardduty',
      stackName: 'MedplumGuardDutyStack',
      guardDutyMalwareProtectionEnabled: true,
      clamScanEnabled: false,
    });

    await expect(main({ config: filename })).resolves.not.toThrow();
    await unlink(filename);
  });

  test('Bedrock grants the server invoke permissions', async () => {
    const sourceConfig = {
      ...baseConfig,
      stackName: 'MedplumBedrockStack',
      bedrockEnabled: true,
    } as unknown as MedplumSourceInfraConfig;
    const config = await normalizeInfraConfig(sourceConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    template.hasResourceProperties('AWS::IAM::Role', {
      Description: 'Medplum Server Task Execution Role',
      Policies: Match.arrayWith([
        Match.objectLike({
          PolicyDocument: Match.objectLike({
            Statement: Match.arrayWith([
              Match.objectLike({
                Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
                Resource: [
                  Match.stringLikeRegexp('foundation-model/\\*$'),
                  Match.stringLikeRegexp('inference-profile/\\*$'),
                  Match.stringLikeRegexp('project/\\*$'),
                ],
              }),
            ]),
          }),
        }),
      ]),
    });
  });

  test.each([false, true])('GuardDuty (on-demand only %s) grants the server scan permissions', async (onDemandOnly) => {
    const sourceConfig = {
      ...baseConfig,
      stackName: `MedplumGuardDutyScan${onDemandOnly}Stack`,
      guardDutyMalwareProtectionEnabled: true,
      guardDutyMalwareProtectionOnDemandOnly: onDemandOnly,
    } as unknown as MedplumSourceInfraConfig;
    const config = await normalizeInfraConfig(sourceConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    template.hasResourceProperties('AWS::IAM::Role', {
      Description: 'Medplum Server Task Execution Role',
      Policies: Match.arrayWith([
        Match.objectLike({
          PolicyDocument: Match.objectLike({
            Statement: Match.arrayWith([
              Match.objectLike({
                Action: [
                  's3:GetObject',
                  's3:PutObject',
                  's3:DeleteObject',
                  's3:GetObjectTagging',
                  's3:PutObjectTagging',
                ],
                Resource: 'arn:aws:s3:::medplum-storage/*',
              }),
              Match.objectLike({ Action: 'guardduty:SendObjectMalwareScan', Resource: '*' }),
            ]),
          }),
        }),
      ]),
    });
  });

  test.each([
    [true, ['guardduty-on-demand-only/'], { StringEquals: { [scanStatusTag]: 'THREATS_FOUND' } }],
    [false, Match.absent(), { StringNotEquals: { [scanStatusTag]: 'NO_THREATS_FOUND' } }],
  ])(
    'GuardDuty on-demand only (%s) sets the plan prefixes and read gate',
    async (onDemandOnly, prefixes, condition) => {
      const config = await normalizeInfraConfig({
        ...baseConfig,
        stackName: `MedplumGuardDutyOnDemandOnly${onDemandOnly}Stack`,
        guardDutyMalwareProtectionEnabled: true,
        guardDutyMalwareProtectionOnDemandOnly: onDemandOnly,
      } as unknown as MedplumSourceInfraConfig);
      const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

      template.hasResourceProperties('AWS::GuardDuty::MalwareProtectionPlan', {
        ProtectedResource: { S3Bucket: Match.objectLike({ ObjectPrefixes: prefixes }) },
      });
      const readGates = Object.values(template.findResources('AWS::S3::BucketPolicy')).flatMap((policy) =>
        (policy.Properties.PolicyDocument.Statement as { Action: unknown; Condition?: unknown }[]).filter(
          (s) => JSON.stringify(s.Action) === JSON.stringify(['s3:GetObject', 's3:GetObjectVersion'])
        )
      );
      expect(readGates.map((s) => s.Condition)).toStrictEqual([condition]);
    }
  );

  test('No on-demand scan permissions without GuardDuty', async () => {
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumNoGuardDutyScanStack',
    } as unknown as MedplumSourceInfraConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    expect(JSON.stringify(template.toJSON())).not.toContain('guardduty:SendObjectMalwareScan');
    template.hasResourceProperties('AWS::IAM::Role', {
      Description: 'Medplum Server Task Execution Role',
      Policies: Match.arrayWith([
        Match.objectLike({
          PolicyDocument: Match.objectLike({
            Statement: Match.arrayWith([
              Match.objectLike({
                Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
                Resource: 'arn:aws:s3:::medplum-storage/*',
              }),
            ]),
          }),
        }),
      ]),
    });
  });

  test('storageBotInputExpirationDays expires only the bot input prefix', async () => {
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumBotInputExpirationStack',
      storageBotInputExpirationDays: 30,
    } as unknown as MedplumSourceInfraConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'medplum-storage',
      LifecycleConfiguration: {
        Rules: [
          {
            Id: 'ExpireBotInput',
            Prefix: 'bot/',
            Status: 'Enabled',
            ExpirationInDays: 30,
            NoncurrentVersionExpiration: { NoncurrentDays: 1 },
          },
          { Id: 'ExpireBotInputDeleteMarkers', Prefix: 'bot/', Status: 'Enabled', ExpiredObjectDeleteMarker: true },
        ],
      },
    });
  });

  test('S3 gateway endpoint routes only the private subnets when s3GatewayEndpointEnabled', async () => {
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumS3GatewayEndpointStack',
      s3GatewayEndpointEnabled: true,
    } as unknown as MedplumSourceInfraConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    const routeTables = backEndS3GatewayEndpoints(template).map((props) =>
      (props.RouteTableIds as { Ref: string }[]).map((r) => r.Ref)
    );
    expect(routeTables).toStrictEqual([
      [
        expect.stringMatching(/^BackEndVPCPrivateSubnet1RouteTable/),
        expect.stringMatching(/^BackEndVPCPrivateSubnet2RouteTable/),
      ],
    ]);
  });

  test('No S3 gateway endpoint by default', async () => {
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumNoS3GatewayEndpointStack',
    } as unknown as MedplumSourceInfraConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    expect(backEndS3GatewayEndpoints(template)).toHaveLength(0);
  });

  test('vpcInterfaceEndpoints adds private-DNS endpoints in the private subnets', async () => {
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumInterfaceEndpointsStack',
      vpcInterfaceEndpoints: ['logs', 's3tables'],
    } as unknown as MedplumSourceInfraConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    const endpoints = Object.values(
      template.findResources('AWS::EC2::VPCEndpoint', { Properties: { VpcEndpointType: 'Interface' } })
    ).map((resource) => resource.Properties);
    expect(endpoints).toStrictEqual([
      expect.objectContaining({ ServiceName: 'com.amazonaws.us-east-1.logs', PrivateDnsEnabled: true }),
      expect.objectContaining({ ServiceName: 'com.amazonaws.us-east-1.s3tables', PrivateDnsEnabled: true }),
    ]);
    for (const endpoint of endpoints) {
      expect((endpoint.SubnetIds as { Ref: string }[]).map((s) => s.Ref)).toStrictEqual([
        expect.stringMatching(/^BackEndVPCPrivateSubnet1Subnet/),
        expect.stringMatching(/^BackEndVPCPrivateSubnet2Subnet/),
      ]);
    }
  });

  test('wafBlockRules and wafBlockedIpAddresses', async () => {
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumWafBlockStack',
      wafBlockRules: ['AWSManagedRulesAmazonIpReputationList'],
      wafBlockedIpAddresses: ['203.0.113.4', '198.51.100.0/24', '2001:db8::1'],
    } as unknown as MedplumSourceInfraConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    template.hasResourceProperties('AWS::WAFv2::IPSet', {
      Name: 'MedplumWafBlockStack-BackEndWAF-BlockedIPv4',
      Scope: 'REGIONAL',
      IPAddressVersion: 'IPV4',
      Addresses: ['203.0.113.4/32', '198.51.100.0/24'],
    });
    template.hasResourceProperties('AWS::WAFv2::IPSet', {
      Name: 'MedplumWafBlockStack-FrontEndWAF-BlockedIPv6',
      Scope: 'CLOUDFRONT',
      IPAddressVersion: 'IPV6',
      Addresses: ['2001:db8::1/128'],
    });

    const webAcls = Object.values(template.findResources('AWS::WAFv2::WebACL'));
    expect(webAcls).toHaveLength(3);
    for (const webAcl of webAcls) {
      const rules = webAcl.Properties.Rules as Record<string, any>[];
      expect(rules[0]).toMatchObject({ Name: 'IPBlockListIPv4Rule', Priority: 1, Action: { Block: {} } });
      expect(rules[1]).toMatchObject({ Name: 'IPBlockListIPv6Rule', Priority: 2, Action: { Block: {} } });
      expect(rules.find((r) => r.Name === 'AWS-AWSManagedRulesAmazonIpReputationList')?.OverrideAction).toStrictEqual({
        None: {},
      });
      expect(rules.find((r) => r.Name === 'AWSManagedRulesAnonymousIpList')?.OverrideAction).toStrictEqual({
        Count: {},
      });
    }
  });

  test('wafLogFilterLabels', async () => {
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumWafLogFilterStack',
      mtlsDomainName: 'mtls.medplum.com',
      mtlsSslCertArn: 'arn:aws:acm:us-east-1:647991932601:certificate/19d85245-0a1d-4bf5-9789-23082b1a15fc',
      wafLogGroupName: 'aws-waf-logs-medplum',
      wafLogGroupCreate: true,
      wafLogFilterLabels: ['awswaf:managed:aws:anonymous-ip-list:AnonymousIPList'],
    } as unknown as MedplumSourceInfraConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    expect(
      Object.keys(
        template.findResources('AWS::Logs::LogGroup', { Properties: { LogGroupName: 'aws-waf-logs-medplum' } })
      )
    ).toStrictEqual([expect.stringMatching(/^BackEndWAFLogs/)]);
    template.resourceCountIs('AWS::WAFv2::LoggingConfiguration', 4);
    for (const logging of Object.values(template.findResources('AWS::WAFv2::LoggingConfiguration'))) {
      const destination = JSON.stringify(logging.Properties.LogDestinationConfigs);
      expect(destination).toContain(':log-group:aws-waf-logs-medplum"');
      expect(logging.DependsOn).toContainEqual(expect.stringMatching(/^BackEndWAFLogs/));
    }
    template.allResourcesProperties('AWS::WAFv2::LoggingConfiguration', {
      LoggingFilter: {
        DefaultBehavior: 'DROP',
        Filters: [
          {
            Behavior: 'KEEP',
            Requirement: 'MEETS_ANY',
            Conditions: [
              { ActionCondition: { Action: 'BLOCK' } },
              { LabelNameCondition: { LabelName: 'awswaf:managed:aws:anonymous-ip-list:AnonymousIPList' } },
            ],
          },
        ],
      },
    });
  });

  test('Invalid WAF block config', async () => {
    const unknownRule = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumWafUnknownRuleStack',
      wafBlockRules: ['NotARuleGroup'],
    } as unknown as MedplumSourceInfraConfig);
    expect(() => new MedplumStack(new App(), unknownRule)).toThrow('Unknown wafBlockRules: NotARuleGroup');

    const labelsWithoutLogGroup = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumWafLabelsWithoutLogGroupStack',
      wafLogFilterLabels: ['awswaf:managed:aws:anonymous-ip-list:AnonymousIPList'],
    } as unknown as MedplumSourceInfraConfig);
    expect(() => new MedplumStack(new App(), labelsWithoutLogGroup)).toThrow(
      'wafLogFilterLabels requires wafLogGroupName'
    );
  });

  test('No storage lifecycle rules without storageBotInputExpirationDays', async () => {
    const config = await normalizeInfraConfig({
      ...baseConfig,
      stackName: 'MedplumNoBotInputExpirationStack',
    } as unknown as MedplumSourceInfraConfig);
    const template = Template.fromStack(new MedplumStack(new App(), config).primaryStack);

    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'medplum-storage',
      LifecycleConfiguration: Match.absent(),
    });
  });

  // Regression test for https://github.com/medplum/medplum/issues/8985:
  // The default ElastiCache node type was `cache.t2.medium`, but AWS no longer
  // allows creating new ElastiCache clusters on T2 instances, so fresh deploys
  // failed. The default must be a current-generation node type.
  test('Default cacheNodeType is a supported instance type', async () => {
    const sourceConfig = {
      ...baseConfig,
      stackName: 'MedplumDefaultCacheNodeTypeStack',
    } as unknown as MedplumSourceInfraConfig;
    const config = await normalizeInfraConfig(sourceConfig);
    const app = new App();
    const stack = new MedplumStack(app, config);
    const template = Template.fromStack(stack.primaryStack);

    template.resourcePropertiesCountIs('AWS::ElastiCache::ReplicationGroup', { CacheNodeType: 'cache.t4g.medium' }, 1);
  });

  // Regression test for https://github.com/medplum/medplum/issues/9287:
  // `loadBalancerLoggingPrefix` was being silently ignored because both
  // `BackEnd.createLoadBalancer` call sites passed `loadBalancerLoggingBucket`
  // (the bucket name) as the prefix argument.
  test('ALB access log prefix uses loadBalancerLoggingPrefix', async () => {
    const sourceConfig = {
      ...baseConfig,
      stackName: 'MedplumAlbAccessLogPrefixStack',
      mtlsDomainName: 'mtls.medplum.com',
      mtlsSslCertArn: 'arn:aws:acm:us-east-1:647991932601:certificate/19d85245-0a1d-4bf5-9789-23082b1a15fc',
    } as unknown as MedplumSourceInfraConfig;
    const config = await normalizeInfraConfig(sourceConfig);
    const app = new App();
    const stack = new MedplumStack(app, config);
    const template = Template.fromStack(stack.primaryStack);

    // Both the main and mTLS ALBs should set `access_logs.s3.prefix` to the
    // configured prefix (`'elb'`), not to the bucket name.
    const loadBalancers = template.findResources('AWS::ElasticLoadBalancingV2::LoadBalancer');
    expect(Object.keys(loadBalancers)).toHaveLength(2);
    template.resourcePropertiesCountIs(
      'AWS::ElasticLoadBalancingV2::LoadBalancer',
      {
        LoadBalancerAttributes: Match.arrayWith([{ Key: 'access_logs.s3.prefix', Value: 'elb' }]),
      },
      2
    );
    template.resourcePropertiesCountIs(
      'AWS::ElasticLoadBalancingV2::LoadBalancer',
      {
        LoadBalancerAttributes: Match.arrayWith([
          { Key: 'access_logs.s3.prefix', Value: baseConfig.loadBalancerLoggingBucket },
        ]),
      },
      0
    );
  });

  test('HTTPS listeners use loadBalancerSslPolicy', async () => {
    const sslPolicy = 'ELBSecurityPolicy-TLS13-1-2-Res-FIPS-PQ-2025-09';
    const sourceConfig = {
      ...baseConfig,
      stackName: 'MedplumSslPolicyStack',
      loadBalancerSslPolicy: sslPolicy,
      mtlsDomainName: 'mtls.medplum.com',
      mtlsSslCertArn: 'arn:aws:acm:us-east-1:647991932601:certificate/19d85245-0a1d-4bf5-9789-23082b1a15fc',
    } as unknown as MedplumSourceInfraConfig;
    const config = await normalizeInfraConfig(sourceConfig);
    const app = new App();
    const stack = new MedplumStack(app, config);
    const template = Template.fromStack(stack.primaryStack);

    template.resourcePropertiesCountIs('AWS::ElasticLoadBalancingV2::Listener', { SslPolicy: sslPolicy }, 2);
  });
});
