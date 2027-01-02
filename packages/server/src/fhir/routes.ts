// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { allOk, badRequest, ContentType, isNotFound, isOk, OperationOutcomeError, stringify } from '@medplum/core';
import type { FhirRequest, HttpMethod } from '@medplum/fhir-router';
import { FhirRouter } from '@medplum/fhir-router';
import type { Resource, ResourceType } from '@medplum/fhirtypes';
import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import { awsTextractHandler } from '../cloud/aws/textract';
import { getConfig } from '../config/loader';
import { AuthenticatedRequestContext, getAuthenticatedContext, tryGetRequestContext } from '../context';
import { authenticateRequest } from '../oauth/middleware';
import { getRawBody } from '../response-locals';
import { getProjectIdFromUrl } from '../util/url';
import { addBatchTelemetryListeners } from './batch-telemetry';
import { bulkDataRouter } from './bulkdata';
import { getBatchFhirQuotaCost } from './fhirquota';
import { jobRouter } from './job';
import { getCapabilityStatement } from './metadata';
import { agentBulkStatusHandler } from './operations/agentbulkstatus';
import { agentFetchLogsHandler } from './operations/agentfetchlogs';
import { agentPushHandler } from './operations/agentpush';
import { agentReloadConfigHandler } from './operations/agentreloadconfig';
import { agentStatsHandler } from './operations/agentstats';
import { agentStatusHandler } from './operations/agentstatus';
import { agentUpgradeHandler } from './operations/agentupgrade';
import { aiOperationHandler } from './operations/ai';
import { assembleHandler } from './operations/assemble';
import { asyncJobCancelHandler } from './operations/asyncjobcancel';
import { binaryPresignedUrlHandler } from './operations/binary-presigned-url';
import { binaryScanHandler } from './operations/binary-scan';
import { appointmentBookHandler } from './operations/book';
import { botInitHandler } from './operations/botinit';
import { appointmentCancelHandler } from './operations/cancel';
import { ccdaExportHandler } from './operations/ccdaexport';
import { chargeItemDefinitionApplyHandler } from './operations/chargeitemdefinitionapply';
import { claimExportGetHandler, claimExportPostHandler } from './operations/claimexport';
import { claimSubmitPostByIdHandler, claimSubmitPostHandler } from './operations/claimsubmit';
import { clearAllWsSubsHandler } from './operations/clearallwssubs';
import { codeSystemImportHandler } from './operations/codesystemimport';
import { codeSystemLookupHandler } from './operations/codesystemlookup';
import { codeSystemValidateCodeHandler } from './operations/codesystemvalidatecode';
import { conceptMapImportHandler } from './operations/conceptmapimport';
import { conceptMapTranslateHandler } from './operations/conceptmaptranslate';
import { appointmentConfirmHandler } from './operations/confirm';
import {
  coverageEligibilitySubmitPostByIdHandler,
  coverageEligibilitySubmitPostHandler,
} from './operations/coverageeligibilityrequestsubmit';
import { csvHandler } from './operations/csv';
import { tryCustomOperation } from './operations/custom';
import { getColumnStatisticsHandler } from './operations/db-column-statistics';
import { configureColumnStatisticsHandler } from './operations/db-configure-column-statistics';
import { dbConfigureIndexesHandler } from './operations/db-configure-indexes';
import { dbIndexBloatHandler } from './operations/db-index-bloat';
import { dbIndexesHandler } from './operations/dbindexes';
import { dbInvalidIndexesHandler } from './operations/dbinvalidindexes';
import { dbSchemaDiffHandler } from './operations/dbschemadiff';
import { dbStatsHandler } from './operations/dbstats';
import { deployHandler } from './operations/deploy';
import { encryptedSecretGetValueHandler, encryptedSecretSetValueHandler } from './operations/encryptedsecret';
import { evaluateMeasureHandler } from './operations/evaluatemeasure';
import { executeHandler } from './operations/execute';
import { expandOperator } from './operations/expand';
import { dbExplainHandler } from './operations/explain';
import { bulkExportHandler, patientExportHandler } from './operations/export';
import { expungeHandler } from './operations/expunge';
import { extractHandler } from './operations/extract';
import { appointmentFindHandler } from './operations/find';
import { getWsBindingTokenHandler } from './operations/getwsbindingtoken';
import { getWsSubProjectStatsHandler } from './operations/getwssubprojectstats';
import { getWsSubStatsHandler } from './operations/getwssubstats';
import { groupExportHandler } from './operations/groupexport';
import { appointmentHoldHandler } from './operations/hold';
import { appLaunchHandler } from './operations/launch';
import { packageInstallHandler } from './operations/packageinstall';
import { patientEverythingHandler } from './operations/patienteverything';
import { patientMatchHandler } from './operations/patientmatch';
import { patientSummaryHandler } from './operations/patientsummary';
import { planDefinitionApplyHandler } from './operations/plandefinitionapply';
import { projectRateLimitsHandler } from './operations/project-rate-limits';
import { projectArchiveHandler } from './operations/projectarchive';
import { projectCloneHandler } from './operations/projectclone';
import { projectInitHandler } from './operations/projectinit';
import { projectRestoreHandler } from './operations/projectrestore';
import { rebuildBaseDefinitionsOperation } from './operations/rebuild-base-definitions';
import { refreshReferenceDisplayHandler } from './operations/refresh-reference-display';
import { appointmentRescheduleHandler } from './operations/reschedule';
import { userRescopeOperation } from './operations/rescope';
import { resourceGraphHandler } from './operations/resourcegraph';
import { rotateSecretHandler } from './operations/rotatesecret';
import { setAccountsHandler } from './operations/set-accounts';
import { generateSmartHealthCardHandler, verifySmartHealthCardHandler } from './operations/smarthealthcards';
import { generateSmartHealthLinkHandler, resolveSmartHealthLinkHandler } from './operations/smarthealthlinks';
import { structureDefinitionExpandProfileHandler } from './operations/structuredefinitionexpandprofile';
import { codeSystemSubsumesOperation } from './operations/subsumes';
import { updateUserEmailOperation } from './operations/update-user-email';
import { valueSetValidateOperation } from './operations/valuesetvalidatecode';
import { sendOutcome } from './outcomes';
import type { ResendSubscriptionsOptions } from './repo';
import { validateRepositoryResourceStrictly } from './repository/validation';
import { sendFhirResponse } from './response';
import { smartConfigurationHandler, smartStylingHandler } from './smart';
import { getTerminologyCapabilities } from './terminology-capabilities';

export const fhirRouter = Router();

let internalFhirRouter: FhirRouter;

// OperationOutcome interceptor
fhirRouter.use(function setupResponseInterceptors(req: Request, res: Response, next: NextFunction) {
  const oldJson = res.json;
  const oldSend = res.send;

  res.json = (data: any) => {
    // Restore the original json to avoid double response
    // See: https://stackoverflow.com/a/60817116
    res.json = oldJson;

    // FHIR "Prefer" header preferences
    // See: https://www.hl7.org/fhir/http.html#ops
    // Prefer: return=minimal
    // Prefer: return=representation
    // Prefer: return=OperationOutcome
    const prefer = req.get('Prefer');
    if (prefer === 'return=minimal') {
      return res.send();
    }

    if (!res.get('Content-Type')) {
      res.contentType(ContentType.JSON);
    }

    const pretty = req.query._pretty === 'true';

    if (res.get('Content-Type')?.startsWith(ContentType.FHIR_JSON)) {
      let legacyFhirJsonResponseFormat: boolean | undefined;
      try {
        const ctx = getAuthenticatedContext();
        legacyFhirJsonResponseFormat = ctx.project.systemSetting?.find(
          (s) => s.name === 'legacyFhirJsonResponseFormat'
        )?.valueBoolean;
      } catch {
        // Ignore errors since unauthenticated requests also use this middleware
      }

      if (!legacyFhirJsonResponseFormat) {
        return res.send(stringify(data, pretty));
      }
    }

    // Default JSON response
    return res.send(JSON.stringify(data, undefined, pretty ? 2 : undefined));
  };
  res.send = (...args: any[]) => {
    // Restore the original method to avoid double response
    // See: https://stackoverflow.com/a/60817116
    res.send = oldSend;

    const ctx = tryGetRequestContext();
    if (ctx?.fhirRateLimiter) {
      // Attach rate limit header before sending first part of response body
      ctx.fhirRateLimiter.attachRateLimitHeader(res);
    }

    return oldSend.call(res, ...args);
  };
  next();
});

// Public routes do not require authentication
const publicRoutes = Router();
fhirRouter.use(publicRoutes);

// Metadata / CapabilityStatement
publicRoutes.get('/metadata', async (req: Request, res: Response) => {
  if (req.query.mode === 'terminology') {
    res.status(200).json(await getTerminologyCapabilities());
    return;
  }
  // Only callers authenticated in the project get its statement; all others get the public one
  const ctx = tryGetRequestContext();
  const isProjectCaller =
    ctx instanceof AuthenticatedRequestContext && getProjectIdFromUrl(req.originalUrl) === ctx.project.id;
  res.status(200).json(getCapabilityStatement(isProjectCaller ? req.originalUrl : undefined));
});

// FHIR Versions
publicRoutes.get(['/$versions', '/%24versions'], (_req: Request, res: Response) => {
  res.status(200).json({ versions: ['4.0'], default: '4.0' });
});

// SMART-on-FHIR configuration
// Medplum hosts the SMART well-known both at the root and at the /fhir/R4 paths.
// See: https://build.fhir.org/ig/HL7/smart-app-launch/conformance.html#sample-request
publicRoutes.get('/.well-known/smart-configuration', smartConfigurationHandler);
publicRoutes.get('/.well-known/smart-styles.json', smartStylingHandler);

// Protected routes require authentication
const protectedRoutes = Router().use(authenticateRequest);
fhirRouter.use(protectedRoutes);

// CSV Export (cannot use FhirRouter due to CSV output)
protectedRoutes.get(['/:resourceType/$csv', '/:resourceType/%24csv'], csvHandler);

// AI $ai operation - handled directly in Express routes to support streaming
protectedRoutes.post(['/$ai', '/%24ai'], aiOperationHandler);

// Agent $push operation (cannot use FhirRouter due to HL7 and DICOM output)
protectedRoutes.post(['/Agent/$push', '/Agent/%24push'], agentPushHandler);
protectedRoutes.post(['/Agent/:id/$push', '/Agent/:id/%24push'], agentPushHandler);

// Bot $execute operation
// Allow extra path content after the "$execute" to support external callers who append path info
const botPaths = [
  '/Bot/$execute',
  '/Bot/%24execute',
  '/Bot/:id/$execute',
  '/Bot/:id/%24execute',
  '/Bot/$execute/*splat',
  '/Bot/%24execute/*splat',
  '/Bot/:id/$execute/*splat',
  '/Bot/:id/%24execute/*splat',
];
protectedRoutes.get(botPaths, executeHandler);
protectedRoutes.post(botPaths, executeHandler);

// Bulk Data
protectedRoutes.use('/bulkdata', bulkDataRouter);

// Async Job
protectedRoutes.use('/job', jobRouter);

/**
 * Returns the internal FHIR router.
 * This function will be executed on every request.
 * @returns The lazy initialized internal FHIR router.
 */
function getInternalFhirRouter(): FhirRouter {
  if (!internalFhirRouter) {
    internalFhirRouter = initInternalFhirRouter();
  }
  return internalFhirRouter;
}

/**
 * Returns a new FHIR router.
 * This function should only be called once on the first request.
 * @returns A new FHIR router with all the internal operations.
 */
function initInternalFhirRouter(): FhirRouter {
  const router = new FhirRouter({
    introspectionEnabled: getConfig().introspectionEnabled,
  });

  // Rebuild base definitions
  router.add('POST', '/$rebuild-base-definitions', rebuildBaseDefinitionsOperation);

  // Project $export
  router.add('GET', '/$export', bulkExportHandler);
  router.add('POST', '/$export', bulkExportHandler);

  // Project $clone
  router.add('POST', '/Project/:id/$clone', projectCloneHandler);

  // Project $archive and $restore
  router.add('POST', '/Project/:id/$archive', projectArchiveHandler);
  router.add('POST', '/$restore', projectRestoreHandler);

  // Project $rate-limits
  router.add('GET', '/Project/:id/$rate-limits', projectRateLimitsHandler);

  // Project $init
  router.add('POST', '/Project/$init', projectInitHandler);

  // Update User email
  router.add('POST', '/User/:id/$update-email', updateUserEmailOperation);

  // Rescope User between server and project scope
  router.add('POST', '/User/:id/$rescope', userRescopeOperation);

  // ConceptMap $translate
  router.add('GET', '/ConceptMap/$translate', conceptMapTranslateHandler);
  router.add('POST', '/ConceptMap/$translate', conceptMapTranslateHandler);
  router.add('GET', '/ConceptMap/:id/$translate', conceptMapTranslateHandler);
  router.add('POST', '/ConceptMap/:id/$translate', conceptMapTranslateHandler);

  // ConceptMap $import
  router.add('POST', '/ConceptMap/$import', conceptMapImportHandler);
  router.add('POST', '/ConceptMap/:id/$import', conceptMapImportHandler);

  // ValueSet $expand operation
  router.add('GET', '/ValueSet/$expand', expandOperator);
  router.add('POST', '/ValueSet/$expand', expandOperator);
  router.add('GET', '/ValueSet/:id/$expand', expandOperator);
  router.add('POST', '/ValueSet/:id/$expand', expandOperator);

  // CodeSystem $import operation
  router.add('POST', '/CodeSystem/$import', codeSystemImportHandler);
  router.add('POST', '/CodeSystem/:id/$import', codeSystemImportHandler);

  // CodeSystem $lookup operation
  router.add('GET', '/CodeSystem/$lookup', codeSystemLookupHandler);
  router.add('POST', '/CodeSystem/$lookup', codeSystemLookupHandler);
  router.add('GET', '/CodeSystem/:id/$lookup', codeSystemLookupHandler);
  router.add('POST', '/CodeSystem/:id/$lookup', codeSystemLookupHandler);

  // CodeSystem $validate-code operation
  router.add('GET', '/CodeSystem/$validate-code', codeSystemValidateCodeHandler);
  router.add('POST', '/CodeSystem/$validate-code', codeSystemValidateCodeHandler);
  router.add('GET', '/CodeSystem/:id/$validate-code', codeSystemValidateCodeHandler);
  router.add('POST', '/CodeSystem/:id/$validate-code', codeSystemValidateCodeHandler);

  // CodeSystem $subsumes operation
  router.add('GET', '/CodeSystem/$subsumes', codeSystemSubsumesOperation);
  router.add('POST', '/CodeSystem/$subsumes', codeSystemSubsumesOperation);
  router.add('GET', '/CodeSystem/:id/$subsumes', codeSystemSubsumesOperation);
  router.add('POST', '/CodeSystem/:id/$subsumes', codeSystemSubsumesOperation);

  // ValueSet $validate-code operation
  router.add('GET', '/ValueSet/$validate-code', valueSetValidateOperation);
  router.add('POST', '/ValueSet/$validate-code', valueSetValidateOperation);
  router.add('GET', '/ValueSet/:id/$validate-code', valueSetValidateOperation);
  router.add('POST', '/ValueSet/:id/$validate-code', valueSetValidateOperation);

  // Agent $status operation
  router.add('GET', '/Agent/$status', agentStatusHandler);
  router.add('GET', '/Agent/:id/$status', agentStatusHandler);

  // Agent $bulk-status operation
  router.add('GET', '/Agent/$bulk-status', agentBulkStatusHandler);

  // Agent $reload-config operation
  router.add('GET', '/Agent/$reload-config', agentReloadConfigHandler);
  router.add('GET', '/Agent/:id/$reload-config', agentReloadConfigHandler);

  // Agent $upgrade operation
  router.add('GET', '/Agent/$upgrade', agentUpgradeHandler);
  router.add('GET', '/Agent/:id/$upgrade', agentUpgradeHandler);

  // Agent $fetch-logs operation
  router.add('GET', '/Agent/$fetch-logs', agentFetchLogsHandler);
  router.add('GET', '/Agent/:id/$fetch-logs', agentFetchLogsHandler);

  // Agent $stats operation
  router.add('GET', '/Agent/$stats', agentStatsHandler);
  router.add('GET', '/Agent/:id/$stats', agentStatsHandler);

  // AsyncJob $cancel operation
  router.add('POST', '/AsyncJob/:id/$cancel', asyncJobCancelHandler);

  // Binary $presigned-url operation
  router.add('GET', '/Binary/:id/$presigned-url', binaryPresignedUrlHandler);

  // Binary $scan operation
  router.add('POST', '/Binary/:id/$scan', binaryScanHandler);

  router.add('POST', '/EncryptedSecret/:id/$set-value', encryptedSecretSetValueHandler);
  router.add('POST', '/EncryptedSecret/:id/$get-value', encryptedSecretGetValueHandler);

  // Bot $init operation
  router.add('POST', '/Bot/$init', botInitHandler);

  // Bot $deploy operation
  router.add('POST', '/Bot/:id/$deploy', deployHandler);

  // Claim $export operation
  router.add('POST', '/Claim/$export', claimExportPostHandler);
  router.add('GET', '/Claim/:id/$export', claimExportGetHandler);

  // Claim $submit operation (dispatches to the configured claim or prior auth custom operation).
  router.add('POST', '/Claim/$submit', claimSubmitPostHandler);
  router.add('POST', '/Claim/:id/$submit', claimSubmitPostByIdHandler);

  // CoverageEligibilityRequest $submit operation (dispatches to the configured eligibility custom operation).
  router.add('POST', '/CoverageEligibilityRequest/$submit', coverageEligibilitySubmitPostHandler);
  router.add('POST', '/CoverageEligibilityRequest/:id/$submit', coverageEligibilitySubmitPostByIdHandler);

  // Group $export operation
  router.add('GET', '/Group/:id/$export', groupExportHandler);
  router.add('POST', '/Group/:id/$export', groupExportHandler);

  // Patient $export operation
  router.add('GET', '/Patient/$export', patientExportHandler);
  router.add('POST', '/Patient/$export', patientExportHandler);

  // Measure $evaluate-measure operation
  router.add('POST', '/Measure/:id/$evaluate-measure', evaluateMeasureHandler);

  // PlanDefinition $apply operation
  router.add('POST', '/PlanDefinition/:id/$apply', planDefinitionApplyHandler);

  // ChargeItemDefinition $apply operation
  router.add('POST', '/ChargeItemDefinition/:id/$apply', chargeItemDefinitionApplyHandler);

  // Resource $graph operation
  router.add('GET', '/:resourceType/:id/$graph', resourceGraphHandler);

  // Resource $set-accounts operation
  router.add('POST', '/:resourceType/:id/$set-accounts', setAccountsHandler);

  // Resource $refresh-reference-display operation
  router.add('POST', '/:resourceType/:id/$refresh-reference-display', refreshReferenceDisplayHandler);

  // Patient $match operation
  router.add('POST', '/Patient/$match', patientMatchHandler);

  // Patient $everything operation
  router.add('GET', '/Patient/:id/$everything', patientEverythingHandler);
  router.add('POST', '/Patient/:id/$everything', patientEverythingHandler);

  // Patient $summary operation
  router.add('GET', '/Patient/:id/$summary', patientSummaryHandler);
  router.add('POST', '/Patient/:id/$summary', patientSummaryHandler);

  // Patient $ccda-export operation
  router.add('GET', '/Patient/:id/$ccda-export', ccdaExportHandler);
  router.add('POST', '/Patient/:id/$ccda-export', ccdaExportHandler);

  // SMART Health Cards operations
  router.add('POST', '/Patient/:id/$generate-smart-health-card', generateSmartHealthCardHandler);
  router.add('POST', '/$verify-smart-health-card', verifySmartHealthCardHandler);

  // SMART Health Links operations
  router.add('POST', '/Patient/:id/$generate-smart-health-link', generateSmartHealthLinkHandler);
  router.add('POST', '/$resolve-smart-health-link', resolveSmartHealthLinkHandler);

  // Questionnaire $assemble operation
  router.add('GET', '/Questionnaire/:id/$assemble', assembleHandler);
  router.add('POST', '/Questionnaire/:id/$assemble', assembleHandler);
  router.add('POST', '/Questionnaire/$assemble', assembleHandler);

  // QuestionnaireResponse $extract operation
  router.add('GET', '/QuestionnaireResponse/:id/$extract', extractHandler);
  router.add('POST', '/QuestionnaireResponse/:id/$extract', extractHandler);
  router.add('POST', '/QuestionnaireResponse/$extract', extractHandler);

  // $expunge operation
  router.add('POST', '/:resourceType/:id/$expunge', expungeHandler);

  // $get-ws-binding-token operation
  router.add('GET', '/Subscription/:id/$get-ws-binding-token', getWsBindingTokenHandler);

  // StructureDefinition $expand-profile operation
  router.add('POST', '/StructureDefinition/$expand-profile', structureDefinitionExpandProfileHandler);

  // ClientApplication $launch
  router.add('GET', '/ClientApplication/:id/$smart-launch', appLaunchHandler);

  // Rotate client secret
  router.add('POST', '/ClientApplication/:id/$rotate-secret', rotateSecretHandler);

  // AWS operations
  router.add('POST', '/:resourceType/:id/$aws-textract', awsTextractHandler);

  // Appointment Scheduling operations
  router.add('GET', '/Appointment/$find', appointmentFindHandler);
  router.add('POST', '/Appointment/$book', appointmentBookHandler);
  router.add('POST', '/Appointment/$hold', appointmentHoldHandler);
  router.add('POST', '/Appointment/:id/$cancel', appointmentCancelHandler);
  router.add('POST', '/Appointment/:id/$confirm', appointmentConfirmHandler);
  router.add('POST', '/Appointment/:id/$reschedule', appointmentRescheduleHandler);

  // PackageRelease $install operation
  router.add('POST', '/PackageRelease/:id/$install', packageInstallHandler);

  // Validate create resource
  router.add('POST', '/:resourceType/$validate', async (req: FhirRequest) => {
    const ctx = getAuthenticatedContext();
    await validateRepositoryResourceStrictly(ctx.repo, getValidateInput(req));
    return [allOk];
  });

  // Reindex resource
  router.add('POST', '/:resourceType/:id/$reindex', async (req: FhirRequest) => {
    const ctx = getAuthenticatedContext();
    const { resourceType, id } = req.params as { resourceType: ResourceType; id: string };
    await ctx.repo.reindexResource(resourceType, id);
    return [allOk];
  });

  // Resend subscriptions for the current version
  router.add('POST', '/:resourceType/:id/$resend', async (req: FhirRequest) => {
    const ctx = getAuthenticatedContext();
    const { resourceType, id } = req.params as { resourceType: ResourceType; id: string };
    const options = req.body as ResendSubscriptionsOptions | undefined;
    // The version is only specified in the URL, using the versioned route below
    await ctx.repo.resendSubscriptions(resourceType, id, { ...options, versionId: undefined });
    return [allOk];
  });

  // Resend subscriptions for a specific historical version
  router.add('POST', '/:resourceType/:id/_history/:vid/$resend', async (req: FhirRequest) => {
    const ctx = getAuthenticatedContext();
    const { resourceType, id, vid } = req.params as { resourceType: ResourceType; id: string; vid: string };
    const options = req.body as ResendSubscriptionsOptions | undefined;
    await ctx.repo.resendSubscriptions(resourceType, id, { ...options, versionId: vid });
    return [allOk];
  });

  // Super admin operations
  router.add('POST', '/$db-stats', dbStatsHandler);
  router.add('GET', '/$db-index-bloat', dbIndexBloatHandler);
  router.add('POST', '/$db-schema-diff', dbSchemaDiffHandler);
  router.add('POST', '/$db-invalid-indexes', dbInvalidIndexesHandler);
  router.add('GET', '/$get-ws-sub-stats', getWsSubStatsHandler);
  router.add('GET', '/$get-ws-sub-project-stats', getWsSubProjectStatsHandler);
  router.add('POST', '/$clear-all-ws-subs', clearAllWsSubsHandler);
  router.add('POST', '/$explain', dbExplainHandler);
  router.add('GET', '/$db-indexes', dbIndexesHandler);
  router.add('POST', '/$db-configure-indexes', dbConfigureIndexesHandler);
  router.add('GET', '/$db-column-statistics', getColumnStatisticsHandler);
  router.add('POST', '/$db-configure-column-statistics', configureColumnStatisticsHandler);

  router.addEventListener('warn', (e: any) => {
    const ctx = getAuthenticatedContext();
    ctx.logger.warn(e.message, { ...e.data, project: ctx.project.id });
  });
  addBatchTelemetryListeners(router);

  return router;
}

// Default route
protectedRoutes.use('{*splat}', async function routeFhirRequest(req: Request, res: Response) {
  const ctx = getAuthenticatedContext();

  const request: FhirRequest = {
    method: req.method as HttpMethod,
    url: stripPrefix(req.originalUrl, '/fhir/R4'),
    pathname: '',
    params: req.params as Record<string, string>,
    query: Object.create(null), // Defer query param parsing to router for consistency
    // Express v5 changed the default value of `req.body` from {} to undefined. A decent number of FHIR handlers
    // rely on the previous behavior, so we defer handling undefined for now
    body: req.body ?? {},
    headers: req.headers,
    config: {
      chainedSearchOnReader: ctx.project.systemSetting?.find((s) => s.name === 'chainedSearchOnReader')?.valueBoolean,
      graphqlBatchedSearchSize: ctx.project.systemSetting?.find((s) => s.name === 'graphqlBatchedSearchSize')
        ?.valueInteger,
      graphqlMaxDepth: ctx.project.systemSetting?.find((s) => s.name === 'graphqlMaxDepth')?.valueInteger,
      graphqlMaxSearches: ctx.project.systemSetting?.find((s) => s.name === 'graphqlMaxSearches')?.valueInteger,
      readonlyBatchOnReader: ctx.project.systemSetting?.find((s) => s.name === 'readonlyBatchOnReader')?.valueBoolean,
      searchOnReader: ctx.project.systemSetting?.find((s) => s.name === 'searchOnReader')?.valueBoolean,
      searchOnReaderResourceTypes: ctx.project.systemSetting
        ?.find((s) => s.name === 'searchOnReaderResourceTypes')
        ?.valueString?.split(',')
        .map((t) => t.trim()),
      transactions: ctx.project.features?.includes('transaction-bundles'),
    },
  };

  const router = getInternalFhirRouter();
  const batchQuotaCost = getBatchFhirQuotaCost(router, request);
  let result =
    batchQuotaCost === undefined
      ? await router.handleRequest(request, ctx.repo)
      : // Charge the whole Bundle once up front instead of once per entry
        await ctx.repo.withPrepaidFhirQuota(batchQuotaCost, () => router.handleRequest(request, ctx.repo));

  // A not found from a built-in operation is final: retrying it as a custom operation would hand its body to a Bot
  if (isNotFound(result[0]) && router.find(request.method, request.url)?.data?.interaction !== 'operation') {
    const customOperationResponse = await tryCustomOperation(request, ctx.repo, getRawBody(res));
    if (customOperationResponse) {
      result = customOperationResponse;
    }
  }

  if (result.length === 1) {
    if (!isOk(result[0])) {
      throw new OperationOutcomeError(result[0]);
    }
    sendOutcome(res, result[0]);
    return;
  }

  await sendFhirResponse(req, res, result[0], result[1], result[2]);
});

function stripPrefix(str: string, prefix: string): string {
  return str.substring(str.indexOf(prefix) + prefix.length);
}

/**
 * Returns the resource to validate from a $validate request.
 * The resource can be posted directly, or wrapped in the "resource" parameter of a Parameters body.
 * See: https://hl7.org/fhir/R4/resource-operation-validate.html
 * @param req - The FHIR request.
 * @returns The resource to validate.
 */
function getValidateInput(req: FhirRequest): Resource {
  const body = req.body as Resource;
  if (body?.resourceType !== 'Parameters') {
    return body;
  }
  const resourceParam = body.parameter?.find((p) => p.name === 'resource');
  if (resourceParam?.resource) {
    return resourceParam.resource;
  }
  if (req.params.resourceType === 'Parameters') {
    // Validating a Parameters resource posted directly
    return body;
  }
  throw new OperationOutcomeError(badRequest('Missing resource parameter'));
}
