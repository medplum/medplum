// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
// Based on https://gist.github.com/statik/f1ac9d6227d98d30c7a7cec0c83f4e64

import type { MedplumInfraConfig } from '@medplum/core';
import { ArnFormat, aws_logs as logs, Stack, aws_wafv2 as wafv2 } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

// One WAF log group per stack, created under the first construct that needs it to keep its logical ID stable
const wafLogGroups = new WeakMap<Stack, logs.LogGroup>();

const awsManagedRules: wafv2.CfnWebACL.RuleProperty[] = [
  // Common Rule Set aligns with major portions of OWASP Core Rule Set
  // https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-baseline.html
  {
    name: 'AWS-AWSManagedRulesCommonRuleSet',
    priority: 10,
    statement: {
      managedRuleGroupStatement: {
        vendorName: 'AWS',
        name: 'AWSManagedRulesCommonRuleSet',
        // Excluding generic RFI body rule for sns notifications
        // https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-list.html
        excludedRules: [
          { name: 'NoUserAgent_HEADER' },
          { name: 'UserAgent_BadBots_HEADER' },
          { name: 'SizeRestrictions_QUERYSTRING' },
          { name: 'SizeRestrictions_Cookie_HEADER' },
          { name: 'SizeRestrictions_BODY' },
          { name: 'SizeRestrictions_URIPATH' },
          { name: 'EC2MetaDataSSRF_BODY' },
          { name: 'EC2MetaDataSSRF_COOKIE' },
          { name: 'EC2MetaDataSSRF_URIPATH' },
          { name: 'EC2MetaDataSSRF_QUERYARGUMENTS' },
          { name: 'GenericLFI_QUERYARGUMENTS' },
          { name: 'GenericLFI_URIPATH' },
          { name: 'GenericLFI_BODY' },
          { name: 'RestrictedExtensions_URIPATH' },
          { name: 'RestrictedExtensions_QUERYARGUMENTS' },
          { name: 'GenericRFI_QUERYARGUMENTS' },
          { name: 'GenericRFI_BODY' },
          { name: 'GenericRFI_URIPATH' },
          { name: 'CrossSiteScripting_COOKIE' },
          { name: 'CrossSiteScripting_QUERYARGUMENTS' },
          { name: 'CrossSiteScripting_BODY' },
          { name: 'CrossSiteScripting_URIPATH' },
        ],
      },
    },
    visibilityConfig: {
      sampledRequestsEnabled: true,
      cloudWatchMetricsEnabled: true,
      metricName: 'AWS-AWSManagedRulesCommonRuleSet',
    },
  },
  // AWS IP Reputation list includes known malicious actors/bots and is regularly updated
  // https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-ip-rep.html
  {
    name: 'AWS-AWSManagedRulesAmazonIpReputationList',
    priority: 20,
    statement: {
      managedRuleGroupStatement: {
        vendorName: 'AWS',
        name: 'AWSManagedRulesAmazonIpReputationList',
      },
    },
    visibilityConfig: {
      sampledRequestsEnabled: true,
      cloudWatchMetricsEnabled: true,
      metricName: 'AWSManagedRulesAmazonIpReputationList',
    },
  },
  // Blocks common SQL Injection
  // https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-use-case.html#aws-managed-rule-groups-use-case-sql-db
  {
    name: 'AWSManagedRulesSQLiRuleSet',
    priority: 30,
    visibilityConfig: {
      sampledRequestsEnabled: true,
      cloudWatchMetricsEnabled: true,
      metricName: 'AWSManagedRulesSQLiRuleSet',
    },
    statement: {
      managedRuleGroupStatement: {
        vendorName: 'AWS',
        name: 'AWSManagedRulesSQLiRuleSet',
        excludedRules: [
          { name: 'SQLi_QUERYARGUMENTS' },
          { name: 'SQLiExtendedPatterns_QUERYARGUMENTS' },
          { name: 'SQLi_BODY' },
          { name: 'SQLiExtendedPatterns_BODY' },
          { name: 'SQLi_COOKIE' },
          { name: 'SQLi_URIPATH' },
        ],
      },
    },
  },
  // Blocks attacks targeting LFI(Local File Injection) for linux systems
  // https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-use-case.html#aws-managed-rule-groups-use-case-linux-os
  {
    name: 'AWSManagedRuleLinux',
    priority: 40,
    visibilityConfig: {
      sampledRequestsEnabled: true,
      cloudWatchMetricsEnabled: true,
      metricName: 'AWSManagedRuleLinux',
    },
    statement: {
      managedRuleGroupStatement: {
        vendorName: 'AWS',
        name: 'AWSManagedRulesLinuxRuleSet',
        excludedRules: [{ name: 'LFI_URIPATH' }, { name: 'LFI_QUERYSTRING' }, { name: 'LFI_COOKIE' }],
      },
    },
  },
  // Anonymous IP list blocks requests from VPNs, proxies, Tor nodes, and hosting providers
  // https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-ip-rep.html#aws-managed-rule-groups-ip-rep-anonymous
  {
    name: 'AWSManagedRulesAnonymousIpList',
    priority: 50,
    visibilityConfig: {
      sampledRequestsEnabled: true,
      cloudWatchMetricsEnabled: true,
      metricName: 'AWSManagedRulesAnonymousIpList',
    },
    statement: {
      managedRuleGroupStatement: {
        vendorName: 'AWS',
        name: 'AWSManagedRulesAnonymousIpList',
        // HostingProviderIPList matches every major cloud provider, which covers
        // legitimate server-to-server API traffic from customer backends and bots
        excludedRules: [{ name: 'HostingProviderIPList' }],
      },
    },
  },
];

/**
 * Builds a set of WAF rules to apply to a web ACL.
 * @param construct - The CDK construct scope.
 * @param id - The ID of the WAF configuration.
 * @param name - The name of the WAF configuration.
 * @param scope - The scope of the WAF configuration.
 * @param ipSetArn - The ARN of the IP set to use for IP allow listing.
 * @param config - The infra config.
 * @returns The WAF rules to apply to the web ACL.
 */
function buildWafRules(
  construct: Construct,
  id: string,
  name: string,
  scope: 'REGIONAL' | 'CLOUDFRONT',
  ipSetArn: string | undefined,
  config: MedplumInfraConfig
): wafv2.CfnWebACL.RuleProperty[] {
  const rules = buildIpBlockRules(construct, id, name, scope, config.wafBlockedIpAddresses);

  const blockRules = new Set(config.wafBlockRules);
  for (const rule of awsManagedRules) {
    const statement = rule.statement as wafv2.CfnWebACL.StatementProperty;
    const groupName = (statement.managedRuleGroupStatement as wafv2.CfnWebACL.ManagedRuleGroupStatementProperty).name;
    const block = blockRules.delete(groupName);
    rules.push({ ...rule, overrideAction: block ? { none: {} } : { count: {} } });
  }
  if (blockRules.size > 0) {
    throw new Error(`Unknown wafBlockRules: ${[...blockRules].join(', ')}`);
  }

  if (ipSetArn) {
    const ipAllowRule: wafv2.CfnWebACL.RuleProperty = {
      name: 'IPAllowListRule',
      priority: 60,
      action: {
        allow: {},
      },
      statement: {
        ipSetReferenceStatement: {
          arn: ipSetArn,
        },
      },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: 'IPAllowListRule',
        sampledRequestsEnabled: true,
      },
    };
    rules.push(ipAllowRule);
  }

  return rules;
}

/**
 * Builds rules that block the configured IP addresses, one IP set per IP version.
 * @param construct - The CDK construct scope.
 * @param id - The ID of the WAF configuration.
 * @param name - The name of the WAF configuration.
 * @param scope - The scope of the WAF configuration.
 * @param ipAddresses - IP addresses or CIDR ranges to block.
 * @returns The WAF rules to apply to the web ACL.
 */
function buildIpBlockRules(
  construct: Construct,
  id: string,
  name: string,
  scope: 'REGIONAL' | 'CLOUDFRONT',
  ipAddresses: string[] | undefined
): wafv2.CfnWebACL.RuleProperty[] {
  const addresses = { IPV4: [] as string[], IPV6: [] as string[] };
  for (const address of ipAddresses ?? []) {
    if (address.includes(':')) {
      addresses.IPV6.push(address.includes('/') ? address : address + '/128');
    } else {
      addresses.IPV4.push(address.includes('/') ? address : address + '/32');
    }
  }

  const rules: wafv2.CfnWebACL.RuleProperty[] = [];
  for (const [version, versionAddresses] of Object.entries(addresses)) {
    if (versionAddresses.length === 0) {
      continue;
    }
    const suffix = version === 'IPV4' ? 'IPv4' : 'IPv6';
    const ipSet = new wafv2.CfnIPSet(construct, `${id}BlockedIpSet${suffix}`, {
      name: `${name}-Blocked${suffix}`,
      scope,
      ipAddressVersion: version,
      addresses: versionAddresses,
    });
    rules.push({
      name: `IPBlockList${suffix}Rule`,
      priority: rules.length + 1,
      action: { block: {} },
      statement: { ipSetReferenceStatement: { arn: ipSet.attrArn } },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: `IPBlockList${suffix}Rule`,
        sampledRequestsEnabled: true,
      },
    });
  }
  return rules;
}

/**
 * Builds a logging filter that keeps blocked requests and requests with any of the given labels.
 * @param labels - Fully qualified WAF label names.
 * @returns The CloudFormation logging filter, or undefined to log all requests.
 */
function buildLoggingFilter(labels: string[] | undefined): Record<string, unknown> | undefined {
  if (!labels?.length) {
    return undefined;
  }
  const conditions: Record<string, unknown>[] = [{ ActionCondition: { Action: 'BLOCK' } }];
  for (const label of labels) {
    conditions.push({ LabelNameCondition: { LabelName: label } });
  }
  return {
    DefaultBehavior: 'DROP',
    Filters: [{ Behavior: 'KEEP', Requirement: 'MEETS_ANY', Conditions: conditions }],
  };
}

/**
 * Builds a WAF.
 * @param construct - The CDK construct scope.
 * @param id - The ID of the WAF configuration.
 * @param name - The name of the WAF configuration.
 * @param scope - The scope of the WAF configuration. Use "CLOUDFRONT" for CloudFront distributions. Use "REGIONAL" for Application Load Balancers.
 * @param ipSetArn - The ARN of the IP set to use for IP allow listing. IP Set scope must match the WAF scope.
 * @param config - The infra config.
 * @returns The WAF construct.
 */
export function buildWaf(
  construct: Construct,
  id: string,
  name: string,
  scope: 'REGIONAL' | 'CLOUDFRONT',
  ipSetArn: string | undefined,
  config: MedplumInfraConfig
): wafv2.CfnWebACL {
  const logGroupName = config.wafLogGroupName;
  const waf = new wafv2.CfnWebACL(construct, id, {
    name,
    scope,
    defaultAction: ipSetArn ? { block: {} } : { allow: {} },
    rules: buildWafRules(construct, id, name, scope, ipSetArn, config),
    visibilityConfig: {
      metricName: `${name}-Metric`,
      cloudWatchMetricsEnabled: true,
      sampledRequestsEnabled: false,
    },
  });

  if (config.wafLogFilterLabels?.length && !logGroupName) {
    throw new Error('wafLogFilterLabels requires wafLogGroupName');
  }

  if (logGroupName) {
    const stack = Stack.of(construct);
    if (config.wafLogGroupCreate && !wafLogGroups.has(stack)) {
      wafLogGroups.set(stack, new logs.LogGroup(construct, 'WAFLogs', { logGroupName }));
    }

    // Keep the original ID for the first WAF in a construct so existing logging configurations are not replaced
    const loggingId = construct.node.tryFindChild('WAFLoggingConfiguration')
      ? `${id}LoggingConfiguration`
      : 'WAFLoggingConfiguration';
    const wafLogging = new wafv2.CfnLoggingConfiguration(construct, loggingId, {
      resourceArn: waf.attrArn,
      // WAF rejects the ":*" suffix of LogGroup.logGroupArn
      logDestinationConfigs: [
        stack.formatArn({
          service: 'logs',
          resource: 'log-group',
          resourceName: logGroupName,
          arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        }),
      ],
      loggingFilter: buildLoggingFilter(config.wafLogFilterLabels),
    });
    wafLogging.addDependency(waf);
    const wafLogGroup = wafLogGroups.get(stack);
    if (wafLogGroup) {
      wafLogging.node.addDependency(wafLogGroup);
    }
  }

  return waf;
}
