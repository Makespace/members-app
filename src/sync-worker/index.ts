import {syncTroubleTickets} from './sync_trouble_ticket';
import {syncEquipmentTrainingSheets} from './sync_training_sheet';
import {runQuizMigration} from '../training-quiz/migrate';
import {runTroubleTicketIngest} from '../trouble-tickets/ingest';
import {notifyTroubleTicketChanges} from './notify_trouble_tickets';
import {notifyDigests} from './notify_digests';
import {notifyRoleChanges} from './notify_role_changes';
import {notifySiteNotifications} from './notify_site_notifications';
import {notifyOwnerAgreementRenewals} from './notify_owner_agreement_renewals';
import {createGmailClientFactory, pullGmailData} from './gmail/pull_gmail_data';
import {initDependencies} from './init-dependencies';
import {GoogleHelpers} from './google/pull_sheet_data';
import {setTimeout} from 'node:timers/promises';
import {SyncWorkerDependencies} from './dependencies';
import {trainingSummaryEmail} from './training-summary/training_summary_email';
import {checkGuideLinks} from './guide-links/check_guide_links';
import {syncMeetupTrainings} from './meetup/sync_meetup_trainings';
import {fetchUpcomingMeetupEvents} from './meetup/fetch-meetup-events';
import { Duration } from 'luxon';
import {notifyPurchaseRequests} from './notify_purchase_requests';
import {notifyPurchaseReceipts} from './notify_purchase_receipts';
import {notifyTrainingSessions} from './notify_training_sessions';
import {notifyRecurlyActivity} from './notify_recurly_activity';

const HEARTBEAT_INTERVAL_MS = 20 * 1000;
const EQUIPMENT_SYNC_CHECK_INTERVAL_MS = 60 * 1000;
const TRAINING_SUMMARY_EMAIL_CHECK_INTERVAL_MS = 20 * 60 * 1000;
const EQUIPMENT_SYNC_INTERVAL_MS = 20 * 60 * 1000;
const TROUBLE_TICKET_SYNC_INTERVAL_MS = 20 * 60 * 1000;
const TROUBLE_TICKET_NOTIFY_INTERVAL_MS = 30 * 1000;
// Summaries are due by the day or the week, so checking hourly is plenty: the
// check itself costs nothing when nobody is due, and nobody notices an email
// arriving an hour either side of when it could have.
const TROUBLE_TICKET_DIGEST_INTERVAL_MS = 60 * 60 * 1000;
// Gmail's history API is cheap (a couple of quota units per call against a
// per-user budget of 250 per second), and managers want the mailbox to feel
// live, so this beats far more often than the sheet syncs.
const GMAIL_SYNC_INTERVAL_MS = 60 * 1000;
const RECURLY_SYNC_INTERVAL_MS = 20 * 60 * 1000;
// The guide site changes about as often as somebody edits a wiki page, and a
// dead link matters in days rather than minutes. Starting from zero means the
// first check happens shortly after a deploy, which is when links are most
// likely to have just been recorded.
const GUIDE_LINK_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const OWNER_AGREEMENT_REMINDER_INTERVAL_MS = 60 * 60 * 1000;
// Matches the Recurly sync: checking more often would only re-read the same
// cached payments.
const RECURLY_ACTIVITY_CHECK_INTERVAL_MS = 20 * 60 * 1000;
// Often enough that a training posted on Meetup shows up within the quarter
// hour, and gently enough for an endpoint we borrow rather than pay for.
const MEETUP_TRAINING_SYNC_INTERVAL_MS = 15 * 60 * 1000;

async function syncExternDataPeriodically(
  deps: SyncWorkerDependencies,
  google: GoogleHelpers
): Promise<never> {
  let lastHeartbeat = Date.now();
  let lastEquipmentSyncCheck = Date.now();
  let lastTroubleTicketCheck = Date.now();
  let lastTroubleTicketNotify = Date.now();
  let lastTroubleTicketDigest = 0;
  let lastGmailSync = 0;
  const gmailClientFactory = createGmailClientFactory(
    deps.conf.GOOGLE_SERVICE_ACCOUNT_KEY_JSON,
    deps.conf.GMAIL_AUTHORIZED_USER_JSON
  );
  let lastTrainingSummaryEmailCheck = Date.now();
  let lastGuideLinkCheck = 0;
  let lastOwnerAgreementReminder = 0;
  let lastRecurlyActivityCheck = 0;
  let lastMeetupTrainingSync = 0;
  while (true) {
    try {
      const now = Date.now();
      if (now - lastMeetupTrainingSync > MEETUP_TRAINING_SYNC_INTERVAL_MS) {
        // Contained, like the guide link check: Meetup being down must not
        // skip the loop's pause and starve everything after it.
        try {
          await syncMeetupTrainings(deps, fetchUpcomingMeetupEvents);
        } catch (err) {
          deps.logger.error(err, 'Meetup training sync failed');
        } finally {
          lastMeetupTrainingSync = Date.now();
        }
      }
      const lastHeartbeatAgoMs = now - lastHeartbeat;
      const lastEquipmentSyncCheckAgoMs = now - lastEquipmentSyncCheck;
      const lastTroubleTicketCheckAgoMs = now - lastTroubleTicketCheck;
      const lastTroubleTicketNotifyAgoMs = now - lastTroubleTicketNotify;
      const lastTroubleTicketDigestAgoMs = now - lastTroubleTicketDigest;
      const lastGmailSyncAgoMs = now - lastGmailSync;
      const lastTrainingSummaryEmailCheckAgoMs =
        now - lastTrainingSummaryEmailCheck;
      const lastGuideLinkCheckAgoMs = now - lastGuideLinkCheck;
      const lastOwnerAgreementReminderAgoMs =
        now - lastOwnerAgreementReminder;

      if (lastHeartbeatAgoMs > HEARTBEAT_INTERVAL_MS) {
        deps.logger.info(
          `Last Heartbeat ${lastHeartbeatAgoMs}ms ago, Last Sync ${lastEquipmentSyncCheckAgoMs}ms ago, Last Trouble Ticket ${lastTroubleTicketCheckAgoMs}ms ago, Last Training Summary Email Check ${lastTrainingSummaryEmailCheckAgoMs}ms ago`
        );
        lastHeartbeat = Date.now();
      }

      if (lastEquipmentSyncCheckAgoMs > EQUIPMENT_SYNC_CHECK_INTERVAL_MS) {
        await syncEquipmentTrainingSheets(
          deps,
          google,
          EQUIPMENT_SYNC_INTERVAL_MS
        );
        // Bring any newly-cached quiz completions into the event log (dedup by
        // rowHash, so already-imported rows are cheap no-ops). Refresh first so
        // the dedup sees the one-time backfill and events from earlier cycles.
        //
        // SAFETY: this appends completions at recordedAt = now, which is only
        // correct once the one-time historical backfill has run. Deploying this
        // before that backfill would claim every historical row's hash at now
        // and prevent it being woven in at its true completedAt. That ordering
        // is enforced by not merging this until the backfill is done.
        await deps.sharedReadModel.asyncRefresh()();
        await runQuizMigration(deps)();
        lastEquipmentSyncCheck = Date.now();
      }

      if (lastTroubleTicketCheckAgoMs > TROUBLE_TICKET_SYNC_INTERVAL_MS) {
        await syncTroubleTickets(
          deps,
          google,
          deps.conf.TROUBLE_TICKET_SHEET,
          TROUBLE_TICKET_SYNC_INTERVAL_MS
        );
        // SAFETY: the ingest appends new tickets at recordedAt = now, which is
        // only correct once the one-time historical backfill has run. Deploying
        // this before that backfill would claim every historical row's hash at
        // now and prevent it being woven in at its true submittedAt. That
        // ordering is enforced by not merging this until the backfill is done.
        await deps.sharedReadModel.asyncRefresh()();
        await runTroubleTicketIngest(deps)();
        lastTroubleTicketCheck = Date.now();
      }

      if (
        deps.conf.GMAIL_IMPORT_MAILBOX !== '' &&
        lastGmailSyncAgoMs > GMAIL_SYNC_INTERVAL_MS
      ) {
        // Contained: a broken Gmail credential must neither hot-loop (the
        // loop's pause is skipped when an error escapes to the outer catch)
        // nor starve the notify/Recurly work later in the loop body. Failures
        // wait a full beat before retrying, like successes.
        try {
          await pullGmailData(
            deps.logger,
            deps.extDB,
            gmailClientFactory,
            deps.conf.GMAIL_IMPORT_MAILBOX,
            deps.conf.GMAIL_FILTER_TO_ADDRESS
          );
        } catch (err) {
          deps.logger.error(err, 'Gmail sync failed');
        } finally {
          lastGmailSync = Date.now();
        }
      }

      if (lastTroubleTicketNotifyAgoMs > TROUBLE_TICKET_NOTIFY_INTERVAL_MS) {
        await notifyTroubleTicketChanges(deps);
        // Somebody made a trainer wants to know what that changed about their
        // email before the first one arrives, so this rides with the live
        // notifier rather than waiting for the hourly summary pass.
        await notifyRoleChanges(deps);
        await notifySiteNotifications(deps);
        await notifyPurchaseRequests(deps);
        await notifyPurchaseReceipts(deps);
        await notifyTrainingSessions(deps);
        lastTroubleTicketNotify = Date.now();
      }

      if (lastTroubleTicketDigestAgoMs > TROUBLE_TICKET_DIGEST_INTERVAL_MS) {
        lastTroubleTicketDigest = Date.now();
        await notifyDigests(deps);
      }

      if (
        lastTrainingSummaryEmailCheckAgoMs >
        TRAINING_SUMMARY_EMAIL_CHECK_INTERVAL_MS
      ) {
        // The background sync worker is expected to always be looking at slightly stale data.
        // If you need up to date data then use the events directly.
        await deps.sharedReadModel.asyncRefresh()();
        await trainingSummaryEmail(deps);
        lastTrainingSummaryEmailCheck = Date.now();
      }

      if (lastGuideLinkCheckAgoMs > GUIDE_LINK_CHECK_INTERVAL_MS) {
        // Contained, like the Gmail pull: an unreachable guide site must not
        // skip the loop's pause and starve everything after it.
        try {
          await deps.sharedReadModel.asyncRefresh()();
          await checkGuideLinks(deps);
        } catch (err) {
          deps.logger.error(err, 'Equipment guide link check failed');
        } finally {
          lastGuideLinkCheck = Date.now();
        }
      }

      if (
        lastOwnerAgreementReminderAgoMs > OWNER_AGREEMENT_REMINDER_INTERVAL_MS
      ) {
        // Contained, like the guide link check: a failing reminder must not
        // skip the loop's pause and starve everything after it.
        try {
          await notifyOwnerAgreementRenewals(deps);
        } catch (err) {
          deps.logger.error(err, 'Owner agreement reminders failed');
        } finally {
          lastOwnerAgreementReminder = Date.now();
        }
      }

      await deps.pullRecurlyData(Duration.fromMillis(RECURLY_SYNC_INTERVAL_MS));

      if (Date.now() - lastRecurlyActivityCheck > RECURLY_ACTIVITY_CHECK_INTERVAL_MS) {
        // Contained, like the guide link check: a failing check must not skip
        // the loop's pause and starve everything after it.
        try {
          await notifyRecurlyActivity(deps);
        } catch (err) {
          deps.logger.error(err, 'Recurly activity check failed');
        } finally {
          lastRecurlyActivityCheck = Date.now();
        }
      }

      await setTimeout(1000);
    } catch (err) {
      deps.logger.error(err, 'Sync worker error');
    }
  }
}

async function run() {
  const deps = initDependencies();
  deps.logger.info(
    'Background sync worker ensuring sheet data tables exist...'
  );
  await deps.ensureExtDBTablesExist();
  deps.logger.info('All data tables exist, starting...');
  await syncExternDataPeriodically(deps, deps.google);
}

run()
  .then(() => console.log('Background worker stopped'))
  .catch(console.error);
