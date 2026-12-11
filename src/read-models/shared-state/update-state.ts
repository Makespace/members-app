import {DomainEvent, StoredDomainEvent} from '../../types/domain-event';
import {StoredPurchaseReceipt} from './purchasing/receipts';
import {UUID} from 'io-ts-types';
import * as O from 'fp-ts/Option';
import {
  areaNameAliasesTable,
  areaEquipmentCategoriesTable,
  areasTable,
  equipmentNameAliasesTable,
  memberDigestsTable,
  memberNotificationEmailsTable,
  memberNotificationPreferencesTable,
  equipmentTable,
  eventStateTable,
  failedEventsTable,
  memberEmailsTable,
  memberFobsTable,
  membersTable,
  ownersTable,
  trainedMemberstable,
  trainersTable,
  trainingQuizCompletionsTable,
  trainingStatsNotificationTable,
  deletedTroubleTicketRowHashesTable,
  troubleTicketAssigneesTable,
  troubleTicketPlusOnesTable,
  memberNumbersTable,
  troubleTicketChangeLogTable,
  troubleTicketNotificationsTable,
  troubleTicketsTable,
  notificationsTable,
  notificationAreaTargetsTable,
  notificationDismissalsTable,
  mailboxArchivedMessagesTable,
  purchasingAreasTable,
  purchasingAreaAreasTable,
  purchasersTable,
  purchaseRequestsTable,
  purchaseRequestNotificationsTable,
  purchasingAreaSpendTable,
  purchasingAreaYearBudgetsTable,
  purchasingAllowancesTable,
  purchasingAreaExtensionsTable,
  einkDisplaysTable,
  trainingSessionsTable,
  trainingSessionAttendeesTable,
  trainingSessionNotificationsTable,
  equipmentTrainingRequirementsTable,
  equipmentTrainingPrerequisitesTable,
  trainingInterestTable,
} from './state';
import {signUpsCloseAt} from '../../training-sessions/sign-ups';
import {BetterSQLite3Database} from 'drizzle-orm/better-sqlite3';
import {and, eq, inArray, isNull, sql} from 'drizzle-orm';
import {isOwnerOfAreaContainingEquipment} from './area/helpers';
import {normaliseEmailAddress} from './normalise-email-address';
import {Logger} from 'pino';
import { DatabaseTransaction } from './database-transaction';
import { addMemberNumberToExisting } from './add-member-number-to-existing';
import { revokeSuperuser } from './revoke-super-user';
import { findUserIdByMemberNumber, findUserIdByEmail } from './member/get';
import { InconsistentEventError } from './inconsistent-event-error';
import { insertMemberNumber } from './insert-member-number';
import { insertMemberEmail } from './insert-member-email';
import { setPrimaryEmailAddress } from './set-primary-email';
import { getEquipmentMinimal, resolveEquipmentByName } from './equipment/get';
import { resolveAreaByName } from './area/get';
import { generateUserId } from './member/generate-user-id';
import {termEndsFor} from '../../owner-agreement/agreement';
import { gravatarHashFromEmail } from '../avatar';

// Appends a board change-log row for a ticket status-change event. The
// event_index is present for every event replayed from the store (external
// untracked events never carry ticket changes); keyed on it so re-projection
// is a no-op.
const recordTicketChange = (
  tx: DatabaseTransaction,
  event: DomainEvent & {ticketId: UUID},
  details: Record<string, string>
) => {
  const eventIndex = (event as unknown as {event_index?: number}).event_index;
  if (eventIndex === undefined) {
    return;
  }
  tx.insert(troubleTicketChangeLogTable)
    .values({
      eventIndex,
      ticketId: event.ticketId,
      at: event.recordedAt,
      actorJson: JSON.stringify(event.actor),
      eventType: event.type,
      detailsJson: JSON.stringify(details),
    })
    .onConflictDoNothing()
    .run();
};

const _updateState =
  (tx: DatabaseTransaction, event: DomainEvent) => {
    switch (event.type) {
      case 'MemberNumberLinkedToEmail': {
        const normalisedEmailAddress = normaliseEmailAddress(event.email);
        const existingUserId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isSome(existingUserId)) {
          throw new InconsistentEventError(
            `Attempted to link email '${event.email}' to '${event.memberNumber}' but that member number already exists as user id '${existingUserId.value}'`
          );
        }
        const existingMember = findUserIdByEmail(tx)(normalisedEmailAddress, false);
        if (O.isSome(existingMember)) {
          throw new InconsistentEventError(
            `Attempted to link email '${event.email}' to ${event.memberNumber} but that email already exists as user id '${existingMember.value}'`
          );
        }

        const newUserId = generateUserId(event.memberNumber);
        tx.insert(membersTable)
          .values({
            userId: newUserId,
            primaryEmailAddress: normalisedEmailAddress,
            gravatarHash: gravatarHashFromEmail(normalisedEmailAddress),
            name: O.fromNullable(event.name),
            formOfAddress: O.fromNullable(event.formOfAddress),
            isSuperUser: false,
            superUserSince: undefined,
            joined: event.recordedAt,
          })
          .run();
        insertMemberNumber(tx, event.memberNumber, newUserId);
        insertMemberEmail(
          tx,
          newUserId,
          normalisedEmailAddress,
          event.recordedAt,
          event.recordedAt,
        );
        setPrimaryEmailAddress(tx, newUserId, normalisedEmailAddress);

        // DEVNOTE - THIS IS INTENTIONALLY DISABLED TO SEE EFFECT
        // Grab any member trained on records that were created before the user was registered.
        // This is needed due to the legacy training import.
        // tx.update(trainedMemberstable)
        //   .set({userId: newUserId})
        //   .where(
        //     and(
        //       eq(trainedMemberstable.memberNumber, event.memberNumber),
        //       isNull(trainedMemberstable.userId)
        //     )
        //   )
        //   .run();
        // 
        break;
      }
      case 'MemberEmailAdded': {
        const normalisedEmailAddress = normaliseEmailAddress(event.email);
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to add email '${normalisedEmailAddress}', unknown member number: '${event.memberNumber}'`);
        }
        const existingEmailUsage = findUserIdByEmail(tx)(normalisedEmailAddress, false);
        if (O.isSome(existingEmailUsage)) {
          throw new InconsistentEventError(
            `Attempted to link email '${event.email}' to ${event.memberNumber} but that email already exists on user id '${existingEmailUsage.value}'`
          );
        }
        insertMemberEmail(
          tx,
          userId.value,
          normalisedEmailAddress,
          event.recordedAt,
          null,
        );
        break;
      }
      case 'MemberEmailVerified': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to verify email, unknown member number: '${event.memberNumber}'`);
        }
        const rows = tx.update(memberEmailsTable)
          .set({verifiedAt: event.recordedAt})
          .where(
            and(
              eq(memberEmailsTable.userId, userId.value),
              eq(
                memberEmailsTable.emailAddress,
                normaliseEmailAddress(event.email)
              )
            )
          )
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to verify email '${event.email}' for member number: '${event.memberNumber}' - unknown email address`
          )
        }
        break;
      }
      case 'MemberEmailLinkedByAdmin': {
        const normalisedEmailAddress = normaliseEmailAddress(event.email);
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to link email '${normalisedEmailAddress}', unknown member number: '${event.memberNumber}'`);
        }
        const existingEmailUsage = findUserIdByEmail(tx)(normalisedEmailAddress, false);
        if (O.isSome(existingEmailUsage) && existingEmailUsage.value !== userId.value) {
          throw new InconsistentEventError(
            `Attempted to link email '${event.email}' to ${event.memberNumber} but that email already exists on user id '${existingEmailUsage.value}'`
          );
        }
        // New to this member, or already added but never verified: either
        // way it is verified from now, on the admin's word. Inserted
        // unverified so the one update below covers both cases, while an
        // address the member verified themselves keeps that standing (the
        // command raises no event for one anyway).
        insertMemberEmail(
          tx,
          userId.value,
          normalisedEmailAddress,
          event.recordedAt,
          null,
        );
        tx.update(memberEmailsTable)
          .set({verifiedAt: event.recordedAt, linkedByAdmin: true})
          .where(
            and(
              eq(memberEmailsTable.userId, userId.value),
              eq(memberEmailsTable.emailAddress, normalisedEmailAddress),
              isNull(memberEmailsTable.verifiedAt)
            )
          )
          .run();
        break;
      }
      case 'MemberPrimaryEmailChanged': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to set primary email to '${event.email}', unknown member number: '${event.memberNumber}'`);
        }
        const normalisedEmailAddress = normaliseEmailAddress(event.email);
        const userIdByEmail = findUserIdByEmail(tx)(normalisedEmailAddress, false);
        if (O.isSome(userIdByEmail)) {
          if (userIdByEmail.value !== userId.value) {
            throw new InconsistentEventError(
              `Attempted to set email '${event.email}' as primary email for ${userId.value} when its registered to ${userIdByEmail.value} already`
            )
          }
        } else {
          throw new InconsistentEventError(
            `Attempted to set unknown email '${event.email}' as primary email for ${userId.value}`
          )
        }
        setPrimaryEmailAddress(
          tx,
          userId.value,
          normalisedEmailAddress
        );
        break;
      }
      case 'MemberEmailVerificationRequested': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to update email verification requested for '${event.email}', unknown member number: '${event.memberNumber}'`);
        }
        const rows = tx.update(memberEmailsTable)
          .set({
            verificationLastSent: event.recordedAt
          })
          .where(
            and(
              eq(memberEmailsTable.userId, userId.value),
              eq(memberEmailsTable.emailAddress, normaliseEmailAddress(event.email))
            )
          )
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to update email verification requested '${event.email}' for member number: '${event.memberNumber}' - unknown email address`
          )
        }
        break;
      }
      case 'MemberFobRecorded': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to record fob '${event.fobId}', unknown member number: '${event.memberNumber}'`);
        }
        // Keyed on fob id: a fob seen again takes the latest access level,
        // and one now held by a different member moves to them.
        tx.insert(memberFobsTable)
          .values({
            fobId: event.fobId,
            userId: userId.value,
            accessLevel: event.accessLevel,
            paxtonName: event.paxtonName,
            recordedAt: event.recordedAt,
          })
          .onConflictDoUpdate({
            target: memberFobsTable.fobId,
            set: {
              userId: userId.value,
              accessLevel: event.accessLevel,
              paxtonName: event.paxtonName,
              recordedAt: event.recordedAt,
            },
          })
          .run();
        break;
      }
      case 'MemberFobRemoved': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to remove fob '${event.fobId}', unknown member number: '${event.memberNumber}'`);
        }
        // Scoped to the member so a stale removal can't take a fob that has
        // since been reassigned to someone else.
        tx.delete(memberFobsTable)
          .where(
            and(
              eq(memberFobsTable.fobId, event.fobId),
              eq(memberFobsTable.userId, userId.value)
            )
          )
          .run();
        break;
      }
      case 'MemberDetailsUpdated': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to update member details, unknown member number: '${event.memberNumber}'`);
        }
        if (event.name) {
          tx.update(membersTable)
            .set({name: O.some(event.name)})
            .where(eq(membersTable.userId, userId.value))
            .run();
        }
        if (event.formOfAddress) {
          tx.update(membersTable)
            .set({formOfAddress: O.some(event.formOfAddress)})
            .where(eq(membersTable.userId, userId.value))
            .run();
        }
        break;
      }
      case 'SuperUserDeclared': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to set as superuser, unknown member number: '${event.memberNumber}'`);
        }
        tx.update(membersTable)
          .set({isSuperUser: true, superUserSince: event.recordedAt})
          .where(eq(membersTable.userId, userId.value))
          .run();
        break;
      }
      case 'SuperUserRevoked': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to revoke superuser, unknown member number: '${event.memberNumber}'`);
        }
        revokeSuperuser(tx, userId.value);
        break;
      }
      case 'EquipmentAdded': {
        tx.insert(equipmentTable)
          .values({
            id: event.id,
            name: event.name,
            areaId: event.areaId,
            category: event.category,
          })
          .run();
        // Late-bind trouble tickets: a backfilled ticket sits earlier in the
        // log than the EquipmentAdded event for the machine it names, so its
        // creation arm could not resolve the name. Link any still-unresolved
        // tickets whose submitted string matches this equipment.
        tx.update(troubleTicketsTable)
          .set({equipmentId: event.id as UUID})
          .where(
            and(
              isNull(troubleTicketsTable.equipmentId),
              sql`lower(trim(${troubleTicketsTable.submittedEquipment})) = ${event.name.trim().toLowerCase()}`
            )
          )
          .run();
        break;
      }
      case 'EquipmentMachinesSet': {
        tx.update(equipmentTable)
          .set({machineNamesJson: JSON.stringify(event.machineNames)})
          .where(eq(equipmentTable.id, event.equipmentId))
          .run();
        break;
      }
      case 'EquipmentCategoryChanged': {
        tx.update(equipmentTable)
          .set({category: event.category})
          .where(eq(equipmentTable.id, event.equipmentId))
          .run();
        break;
      }
      case 'AreaEquipmentCategoryAdded': {
        tx.insert(areaEquipmentCategoriesTable)
          .values({
            id: event.categoryId,
            areaId: event.areaId,
            name: event.name,
            addedAt: event.recordedAt,
          })
          .onConflictDoNothing()
          .run();
        break;
      }
      case 'AreaEquipmentCategoryRemoved': {
        tx.update(equipmentTable)
          .set({areaCategoryId: null})
          .where(eq(equipmentTable.areaCategoryId, event.categoryId))
          .run();
        tx.delete(areaEquipmentCategoriesTable)
          .where(eq(areaEquipmentCategoriesTable.id, event.categoryId))
          .run();
        break;
      }
      case 'AreaEquipmentCategoriesAssigned': {
        for (const {equipmentId, categoryId} of event.assignments) {
          tx.update(equipmentTable)
            .set({areaCategoryId: categoryId})
            .where(eq(equipmentTable.id, equipmentId))
            .run();
        }
        break;
      }
      case 'EquipmentMarkedObsolete': {
        // Soft-hide only: flag the row, keep its trainers/trained-members so no
        // training history is lost.
        const rows = tx
          .update(equipmentTable)
          .set({removedAt: event.recordedAt})
          .where(eq(equipmentTable.id, event.id))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to mark equipment obsolete for ${event.id} - unknown equipment`
          );
        }
        break;
      }
      case 'TrainerAdded': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to add trainer, unknown member number: '${event.memberNumber}'`);
        }
        if (!isOwnerOfAreaContainingEquipment(tx)(event.equipmentId, userId.value)) {
          throw new InconsistentEventError(`Unable to add trainer, user '${userId.value}' is not an owner of the equipment '${event.equipmentId}'`);
        }
        tx.insert(trainersTable)
          .values({
            userId: userId.value,
            equipmentId: event.equipmentId,
            since: event.recordedAt,
            markedTrainerByActor: event.actor,
          })
          .onConflictDoNothing({
            target: [trainersTable.userId, trainersTable.equipmentId],
          })
          .run();
        break;
      }
      case 'TrainerRemoved': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to remove trainer, unknown member number: '${event.memberNumber}'`);
        }
        tx.delete(trainersTable)
          .where(
            and(
              eq(trainersTable.userId, userId.value),
              eq(trainersTable.equipmentId, event.equipmentId)
            )
          )
          .run();
        break;
      }
      case 'MemberTrainedOnEquipment': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);

        // DEVNOTE - THIS IS INTENTIONALLY ENABLED TO SEE EFFECT
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to mark member trained on equipment '${event.equipmentId}', unknown member number: '${event.memberNumber}'`);
        }
        // This invalidates the memberClause bit below because userId will always be Some.

        if (O.isNone(getEquipmentMinimal(tx)(event.equipmentId))) {
          throw new InconsistentEventError(`Unable to mark member trained on equipment '${event.equipmentId}', unknown equipment`);
        }
        // We allow creating 'orphaned' member trained on events to handle the case that a member was marked trained before
        // their record was created during legacy import.
        const memberClause = O.isSome(userId)
          ? eq(trainedMemberstable.userId, userId.value)
          : and(
              isNull(trainedMemberstable.userId),
              eq(trainedMemberstable.memberNumber, event.memberNumber)
            );
        const existingRowClause = and(
          eq(trainedMemberstable.equipmentId, event.equipmentId),
          memberClause
        );
        const existing = O.fromNullable(
          tx
            .select()
            .from(trainedMemberstable)
            .where(existingRowClause)
            .limit(1)
            .get()
        );
        // A bug was previously found here because the trainedAt value from the database
        // truncates the milliseconds in the date. This leads to 2 completely duplicate events
        // appearing different because the times are different (by < 1000 milliseconds). To prevent
        // this we decrease the trainedAt time value by 1000ms. This does mean 2 non-duplicate events
        // within 1s of each other won't progress further but that doesn't matter for the use-case and
        // the information to resolve is lost by the db milliseconds truncation anyway.
        if (
          O.isSome(existing) &&
          existing.value.trainedAt.getTime() - 1000 < event.recordedAt.getTime()
        ) {
          // If we have already marked this member as trained in the past then
          // don't re-mark them as this would refresh their 'trained since'.
          break;
        }

        if (O.isSome(existing)) {
          tx.update(trainedMemberstable)
            .set({
              trainedAt: event.recordedAt,
              trainedByMemberNumber: event.trainedByMemberNumber,
              legacyImport: event.legacyImport,
              markTrainedByActor: event.actor,
            })
            .where(existingRowClause)
            .run();
          break;
        }

        tx.insert(trainedMemberstable)
          .values({
            userId: O.toNullable(userId),
            memberNumber: event.memberNumber,
            equipmentId: event.equipmentId,
            trainedAt: event.recordedAt,
            trainedByMemberNumber: event.trainedByMemberNumber,
            legacyImport: event.legacyImport,
            markTrainedByActor: event.actor,
          })
          .run();
        break;
      }
      case 'MemberTrainedOnEquipmentBy': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to mark member trained on equipment '${event.equipmentId}', unknown member number: '${event.memberNumber}'`);
        }
        if (O.isNone(getEquipmentMinimal(tx)(event.equipmentId))) {
          throw new InconsistentEventError(`Unable to mark member trained on equipment '${event.equipmentId}', unknown equipment`);
        }

        // Note that we don't have any legacy 'MemberTrainedOnEquipmentBy' imports so therefore don't need to handle the case of an orphaned
        // MemberTrainedOnEquipmentBy events.
        const existingRowClause = and(
          eq(trainedMemberstable.equipmentId, event.equipmentId),
          eq(trainedMemberstable.userId, userId.value)
        );
        const existing = O.fromNullable(
          tx
            .select()
            .from(trainedMemberstable)
            .where(existingRowClause)
            .limit(1)
            .get()
        );
        // A bug was previously found here because the trainedAt value from the database
        // truncates the milliseconds in the date. This leads to 2 completely duplicate events
        // appearing different because the times are different (by < 1000 milliseconds). To prevent
        // this we decrease the trainedAt time value by 1000ms. This does mean 2 non-duplicate events
        // within 1s of each other won't progress further but that doesn't matter for the use-case and
        // the information to resolve is lost by the db milliseconds truncation anyway.
        if (
          O.isSome(existing) &&
          existing.value.trainedAt.getTime() - 1000 < event.trainedAt.getTime()
        ) {
          // If we have already marked this member as trained in the past then
          // don't re-mark them as this would refresh their 'trained since'.
          break;
        }
        if (O.isSome(existing)) {
          tx.update(trainedMemberstable)
            .set({
              trainedAt: event.trainedAt,
              trainedByMemberNumber: event.trainedByMemberNumber,
              legacyImport: false,
              markTrainedByActor: event.actor,
            })
            .where(existingRowClause)
            .run();
          break;
        }
        tx.insert(trainedMemberstable)
          .values({
            userId: userId.value,
            memberNumber: event.memberNumber,
            equipmentId: event.equipmentId,
            trainedAt: event.trainedAt,
            trainedByMemberNumber: event.trainedByMemberNumber,
            legacyImport: false,
            markTrainedByActor: event.actor,
          })
          .run();
        break;
      }
      case 'OwnerAgreementSigned': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to mark owner agreement signed, unknown member number: '${event.memberNumber}'`);
        }
        const previous = tx
          .select({agreementTermEnds: membersTable.agreementTermEnds})
          .from(membersTable)
          .where(eq(membersTable.userId, userId.value))
          .get();
        // Renewing carries on from the end of the term already signed for.
        const termEnds = termEndsFor(
          event.agreementVersion,
          event.signedAt,
          O.fromNullable(previous?.agreementTermEnds)
        );
        tx.update(membersTable)
          .set({
            agreementSigned: event.signedAt,
            agreementVersion: event.agreementVersion,
            agreementTermEnds: O.toNullable(termEnds),
            agreementInterestedIn: event.interestedIn,
            agreementReminderSent: null,
          })
          .where(eq(membersTable.userId, userId.value))
          .run();
        break;
      }
      case 'OwnerAgreementReminderSent': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          break;
        }
        // Only counts for the term it was sent about; a renewal since has
        // moved the term on and starts its reminders afresh.
        tx.update(membersTable)
          .set({agreementReminderSent: event.stage})
          .where(
            and(
              eq(membersTable.userId, userId.value),
              eq(membersTable.agreementTermEnds, event.termEnds)
            )
          )
          .run();
        break;
      }
      case 'AreaCreated': {
        tx.insert(areasTable).values({id: event.id, name: event.name}).run();
        break;
      }
      case 'AreaRemoved': {
        tx.delete(areasTable).where(eq(areasTable.id, event.id)).run();
        break;
      }
      case 'AreaEmailUpdated': {
        const rows = tx.update(areasTable)
          .set({email: event.email})
          .where(eq(areasTable.id, event.id))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to mark area email updated for ${event.id} - unknown area`);
        }
        break;
      }
      case 'OwnerAdded': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to add owner, unknown member number: '${event.memberNumber}'`);
        }
        tx.insert(ownersTable)
          .values({
            userId: userId.value,
            areaId: event.areaId,
            ownershipRecordedAt: event.recordedAt,
            markedOwnerByActor: event.actor,
          })
          .run();
        break;
      }
      case 'OwnerRemoved': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to remove owner, unknown member number: '${event.memberNumber}'`);
        }
        tx.delete(ownersTable)
          .where(
            and(
              eq(ownersTable.userId, userId.value),
              eq(ownersTable.areaId, event.areaId)
            )
          )
          .run();
        const equipmentInArea = tx
            .select({equipmentId: equipmentTable.id})
            .from(equipmentTable)
            .where(eq(equipmentTable.areaId, event.areaId))
            .all()
            .map(({equipmentId}) => equipmentId);
        tx.delete(trainersTable)
          .where(
            and(
              inArray(trainersTable.equipmentId, equipmentInArea),
              eq(trainersTable.userId, userId.value)
            )
          )
          .run();
        break;
      }
      case 'EquipmentTrainingSheetRegistered': {
        const rows = tx.update(equipmentTable)
          .set({trainingSheetId: event.trainingSheetId})
          .where(eq(equipmentTable.id, event.equipmentId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to update training sheet for equipment '${event.equipmentId}' - unknown equipment`);
        }
        break;
      }
      case 'EquipmentLearnPointsSet': {
        const rows = tx
          .update(equipmentTable)
          .set({
            learnPoints: event.learnPoints === '' ? null : event.learnPoints,
          })
          .where(eq(equipmentTable.id, event.equipmentId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to set the learn points for equipment '${event.equipmentId}' - unknown equipment`
          );
        }
        break;
      }
      case 'EquipmentRiskAssessmentUrlSet': {
        const rows = tx
          .update(equipmentTable)
          // As with the guide: empty clears it rather than recording a blank.
          .set({
            riskAssessmentUrl:
              event.riskAssessmentUrl === '' ? null : event.riskAssessmentUrl,
          })
          .where(eq(equipmentTable.id, event.equipmentId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to set the risk assessment url for equipment '${event.equipmentId}' - unknown equipment`
          );
        }
        break;
      }
      case 'EquipmentGuideUrlSet': {
        const rows = tx
          .update(equipmentTable)
          // An empty string clears the link rather than recording a blank one.
          .set({guideUrl: event.guideUrl === '' ? null : event.guideUrl})
          .where(eq(equipmentTable.id, event.equipmentId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to set the guide url for equipment '${event.equipmentId}' - unknown equipment`
          );
        }
        break;
      }
      case 'RevokeTrainedOnEquipment': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to revoke training, unknown member number: '${event.memberNumber}'`);
        }
        tx.delete(trainedMemberstable)
          .where(
            and(
              eq(trainedMemberstable.userId, userId.value),
              eq(trainedMemberstable.equipmentId, event.equipmentId)
            )
          )
          .run();
        break;
      }
      case 'MemberRejoinedWithNewNumber': {
        addMemberNumberToExisting(
          tx,
          event.oldMemberNumber,
          event.newMemberNumber,
          event.carryOverTraining
        );
        break;
      }
      case 'MemberRejoinedWithExistingNumber': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to process member rejoining with same member number, unknown member number: '${event.memberNumber}'`);
        }
        revokeSuperuser(tx, userId.value);
        break;
      }
      case 'EquipmentTrainingSheetRemoved': {
        const rows = tx.update(equipmentTable)
          .set({trainingSheetId: null})
          .where(eq(equipmentTable.id, event.equipmentId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to remove training sheet for equipment '${event.equipmentId}' - unknown equipment`);
        }
        break;;
      }
      case 'TrainingStatNotificationSent': {
        const userId = findUserIdByMemberNumber(tx)(event.toMemberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to update training state notification sent, unknown member number: '${event.toMemberNumber}'`);
        }
        tx.insert(trainingStatsNotificationTable)
          .values({
            lastEmailSent: event.recordedAt,
            userId: userId.value,
          })
          .onConflictDoUpdate({
            target: trainingStatsNotificationTable.userId,
            set: {
              lastEmailSent: event.recordedAt,
            },
            setWhere: sql`${trainingStatsNotificationTable.lastEmailSent} < ${event.recordedAt.getTime()}`,
          })
          .run()
        break;
      }
      case 'LinkingMemberNumberToAnAlreadyUsedEmailAttempted': {
        throw new InconsistentEventError(`Tried to link member number '${event.memberNumber}' to email '${event.email}' but it was already in use`);
      }
      case 'TrainingQuizCompleted': {
        // Idempotent: the rowHash primary key means re-importing the same row
        // (or replaying the event) is a no-op.
        tx.insert(trainingQuizCompletionsTable)
          .values({
            rowHash: event.rowHash,
            trainingSheetId: event.trainingSheetId,
            completedAt: event.completedAt,
            memberNumberProvided: event.memberNumberProvided,
            emailProvided: event.emailProvided,
            score: event.score,
            maxScore: event.maxScore,
          })
          .onConflictDoNothing()
          .run();
        break;
      }
      case 'AreaNameAliasAdded': {
        const alias = event.alias.trim();
        if (alias === '') {
          break;
        }
        tx.insert(areaNameAliasesTable)
          .values({alias, areaId: event.areaId})
          .onConflictDoUpdate({
            target: areaNameAliasesTable.alias,
            set: {areaId: event.areaId},
          })
          .run();
        // Late-bind fully-unresolved tickets (no equipment AND no area).
        tx.update(troubleTicketsTable)
          .set({areaId: event.areaId})
          .where(
            and(
              isNull(troubleTicketsTable.equipmentId),
              isNull(troubleTicketsTable.areaId),
              sql`lower(trim(${troubleTicketsTable.submittedEquipment})) = ${alias.toLowerCase()}`
            )
          )
          .run();
        break;
      }
      case 'AreaNameAliasRemoved': {
        tx.delete(areaNameAliasesTable)
          .where(
            and(
              sql`lower(trim(${areaNameAliasesTable.alias})) = ${event.alias.trim().toLowerCase()}`,
              eq(areaNameAliasesTable.areaId, event.areaId)
            )
          )
          .run();
        break;
      }
      case 'EquipmentNameChanged': {
        const name = event.name.trim();
        tx.update(equipmentTable)
          .set({name})
          .where(eq(equipmentTable.id, event.equipmentId))
          .run();
        // The old name keeps working. A trouble ticket whose form still offers
        // the previous label, or one submitted before the rename, resolves
        // through the alias rather than landing in Unassigned.
        const previousName = event.previousName.trim();
        if (previousName !== '' && previousName.toLowerCase() !== name.toLowerCase()) {
          // Do nothing on conflict rather than re-point: if that name is
          // already somebody else's alias, it was deliberate and this rename
          // is not a reason to take it away from them.
          tx.insert(equipmentNameAliasesTable)
            .values({alias: previousName, equipmentId: event.equipmentId})
            .onConflictDoNothing()
            .run();
        }
        break;
      }
      case 'MemberTicketDigestSent': {
        if (!event.suppressed) {
          countNotificationEmail(tx)(event.memberNumber);
        }
        tx.insert(memberDigestsTable)
          .values({
            memberNumber: event.memberNumber,
            cadence: event.cadence,
            sentAt: event.recordedAt,
            upToEventIndex: event.upToEventIndex,
          })
          .onConflictDoUpdate({
            target: [
              memberDigestsTable.memberNumber,
              memberDigestsTable.cadence,
            ],
            set: {
              sentAt: event.recordedAt,
              upToEventIndex: event.upToEventIndex,
            },
          })
          .run();
        break;
      }
      case 'MemberNotificationPreferenceSet': {
        // Only the kind that came with an email counts as one.
        if (event.notified) {
          countNotificationEmail(tx)(event.memberNumber);
        }
        // Following is the absence of a row rather than a row saying
        // 'follow', so there is one way to say it and a member who changes
        // their mind back leaves nothing behind.
        if (event.preference === 'follow') {
          tx.delete(memberNotificationPreferencesTable)
            .where(
              and(
                eq(
                  memberNotificationPreferencesTable.memberNumber,
                  event.memberNumber
                ),
                eq(memberNotificationPreferencesTable.scope, event.scope)
              )
            )
            .run();
          break;
        }
        tx.insert(memberNotificationPreferencesTable)
          .values({
            memberNumber: event.memberNumber,
            scope: event.scope,
            preference: event.preference,
          })
          .onConflictDoUpdate({
            target: [
              memberNotificationPreferencesTable.memberNumber,
              memberNotificationPreferencesTable.scope,
            ],
            set: {preference: event.preference},
          })
          .run();
        break;
      }
      case 'EquipmentNameAliasAdded': {
        const alias = event.alias.trim();
        if (alias === '') {
          break;
        }
        // Re-adding an existing alias re-points it (a mapping correction).
        tx.insert(equipmentNameAliasesTable)
          .values({alias, equipmentId: event.equipmentId})
          .onConflictDoUpdate({
            target: equipmentNameAliasesTable.alias,
            set: {equipmentId: event.equipmentId},
          })
          .run();
        // Late-bind: any still-unresolved ticket whose raw equipment string
        // matches this alias now belongs to the equipment. Only Unassigned
        // tickets - a manual TroubleTicketEquipmentSet is never overridden.
        tx.update(troubleTicketsTable)
          .set({equipmentId: event.equipmentId})
          .where(
            and(
              isNull(troubleTicketsTable.equipmentId),
              sql`lower(trim(${troubleTicketsTable.submittedEquipment})) = ${alias.toLowerCase()}`
            )
          )
          .run();
        break;
      }
      case 'EquipmentNameAliasRemoved': {
        // Tickets already bound through the alias keep their equipment - the
        // removal only stops future/re-run resolution using it.
        tx.delete(equipmentNameAliasesTable)
          .where(
            and(
              sql`lower(trim(${equipmentNameAliasesTable.alias})) = ${event.alias.trim().toLowerCase()}`,
              eq(equipmentNameAliasesTable.equipmentId, event.equipmentId)
            )
          )
          .run();
        break;
      }
      case 'TroubleTicketCreated': {
        // Resolve the raw equipment string to a known equipment record; a miss
        // leaves equipmentId null (the "Unassigned" bucket). Idempotent: the
        // unique rowHash / primary key make re-projecting the same event a
        // no-op.
        // Raised in the app: the member picked the equipment from a list, so
        // there is nothing to resolve.
        const equipmentId =
          event.equipmentId !== null
            ? event.equipmentId
            : event.submittedEquipment
              ? O.toNullable(
                  resolveEquipmentByName(tx)(event.submittedEquipment)
                )
              : null;
        // Placed directly when the event says where it belongs. Otherwise,
        // with no specific machine matched, the label may still name a whole
        // area (directly or via an alias), which is enough to sort the ticket.
        const areaId =
          event.areaId !== null
            ? event.areaId
            : equipmentId === null && event.submittedEquipment
              ? O.toNullable(resolveAreaByName(tx)(event.submittedEquipment))
              : null;
        tx.insert(troubleTicketsTable)
          .values({
            id: event.id,
            // Legacy tickets fail closed until the permission backfill runs.
            permission: event.permission ?? 'manager',
            rowHash: event.rowHash,
            status: 'Todo',
            title: event.title !== '' ? event.title : event.issue,
            submittedAt: event.submittedAt,
            submittedName: event.submittedName,
            submittedMemberNumber: event.submittedMemberNumber,
            providedMemberNumber: event.providedMemberNumber,
            submittedEmail: event.submittedEmail,
            submittedEquipment: event.submittedEquipment,
            equipmentId,
            areaId,
            mailboxConversationId:
              event.mailboxConversationId !== ''
                ? event.mailboxConversationId
                : null,
            responseJson: {
              otherEquipmentDetail: event.otherEquipmentDetail,
              status: event.status,
              attempting: event.attempting,
              issue: event.issue,
              steps: event.steps,
            },
          })
          .onConflictDoNothing()
          .run();
        break;
      }
      case 'TroubleTicketAssigned': {
        const userId = findUserIdByMemberNumber(tx)(event.trainerMemberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(
            `Unable to assign trouble ticket, unknown member number: '${event.trainerMemberNumber}'`
          );
        }
        const ticket = tx
          .select({status: troubleTicketsTable.status})
          .from(troubleTicketsTable)
          .where(eq(troubleTicketsTable.id, event.ticketId))
          .get();
        if (ticket === undefined) {
          throw new InconsistentEventError(
            `Unable to assign unknown trouble ticket '${event.ticketId}'`
          );
        }
        tx.insert(troubleTicketAssigneesTable)
          .values({
            ticketId: event.ticketId,
            userId: userId.value,
            memberNumber: event.trainerMemberNumber,
            assignedAt: event.recordedAt,
          })
          .onConflictDoNothing({
            target: [
              troubleTicketAssigneesTable.ticketId,
              troubleTicketAssigneesTable.userId,
            ],
          })
          .run();
        // Picking up a ticket (from Todo, Needs Help or Parked) moves it to In
        // Progress. Assigning an already In Progress ticket just adds another
        // trainer.
        if (
          ticket.status === 'Todo' ||
          ticket.status === 'Needs Help' ||
          ticket.status === 'Parked'
        ) {
          tx.update(troubleTicketsTable)
            .set({status: 'In Progress'})
            .where(eq(troubleTicketsTable.id, event.ticketId))
            .run();
        }
        // Who it went to, so the change log can tell somebody picking a
        // ticket up from somebody handing it on.
        recordTicketChange(tx, event, {
          assignee: String(event.trainerMemberNumber),
          ...(event.comment !== '' ? {comment: event.comment} : {}),
        });
        break;
      }
      case 'TroubleTicketResolved': {
        const rows = tx
          .update(troubleTicketsTable)
          .set({status: 'Resolved'})
          .where(eq(troubleTicketsTable.id, event.ticketId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to resolve unknown trouble ticket '${event.ticketId}'`
          );
        }
        // A resolved ticket is done - clear its assignees.
        tx.delete(troubleTicketAssigneesTable)
          .where(eq(troubleTicketAssigneesTable.ticketId, event.ticketId))
          .run();
        // Whether the submitter was told. A quiet resolution is usually
        // tidying up - the historic backlog was closed this way - so pages
        // that report recent activity can leave those out.
        recordTicketChange(tx, event, {
          summary: event.summary,
          quiet: event.quiet ? 'true' : 'false',
        });
        break;
      }
      case 'TroubleTicketParked': {
        const rows = tx
          .update(troubleTicketsTable)
          .set({status: 'Parked'})
          .where(eq(troubleTicketsTable.id, event.ticketId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to park unknown trouble ticket '${event.ticketId}'`
          );
        }
        recordTicketChange(tx, event, {
          whyParked: event.whyParked,
          pathToResolution: event.pathToResolution,
          intermediateActions: event.intermediateActions,
        });
        break;
      }
      case 'TroubleTicketNeedsHelp': {
        const rows = tx
          .update(troubleTicketsTable)
          .set({status: 'Needs Help'})
          .where(eq(troubleTicketsTable.id, event.ticketId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to flag unknown trouble ticket '${event.ticketId}' as needing help`
          );
        }
        recordTicketChange(tx, event, {
          whatTried: event.whatTried,
          whyDidntWork: event.whyDidntWork,
        });
        // The trainer who flagged it is unassigned so another can pick it up.
        if (event.actor.tag === 'user') {
          const actorUserId = findUserIdByMemberNumber(tx)(
            event.actor.user.memberNumber
          );
          if (O.isSome(actorUserId)) {
            tx.delete(troubleTicketAssigneesTable)
              .where(
                and(
                  eq(troubleTicketAssigneesTable.ticketId, event.ticketId),
                  eq(troubleTicketAssigneesTable.userId, actorUserId.value)
                )
              )
              .run();
          }
        }
        break;
      }
      case 'TroubleTicketUpdatePosted': {
        const ticket = tx
          .select({id: troubleTicketsTable.id})
          .from(troubleTicketsTable)
          .where(eq(troubleTicketsTable.id, event.ticketId))
          .get();
        if (ticket === undefined) {
          throw new InconsistentEventError(
            `Unable to post an update on unknown trouble ticket '${event.ticketId}'`
          );
        }
        // Progress only: the status stays where it is.
        recordTicketChange(tx, event, {update: event.update});
        break;
      }
      case 'TroubleTicketEquipmentSet': {
        const rows = tx
          .update(troubleTicketsTable)
          .set({equipmentId: event.equipmentId})
          .where(eq(troubleTicketsTable.id, event.ticketId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to set equipment for unknown trouble ticket '${event.ticketId}'`
          );
        }
        recordTicketChange(tx, event, {
          equipmentId: event.equipmentId ?? '',
        });
        break;
      }
      case 'TroubleTicketClaimed': {
        const rows = tx
          .update(troubleTicketsTable)
          .set({
            submittedMemberNumber: event.memberNumber,
            providedMemberNumber: null,
          })
          .where(eq(troubleTicketsTable.id, event.ticketId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to claim unknown trouble ticket '${event.ticketId}'`
          );
        }
        recordTicketChange(tx, event, {
          memberNumber: event.memberNumber.toString(),
        });
        break;
      }
      case 'TroubleTicketNotificationSent': {
        tx.insert(troubleTicketNotificationsTable)
          .values({
            notifiedEventIndex: event.notifiedEventIndex,
            recipientsJson: JSON.stringify(event.recipients),
          })
          .onConflictDoNothing()
          .run();
        event.recipientMemberNumbers.forEach(countNotificationEmail(tx));
        break;
      }
      case 'TroubleTicketPlusOneSet': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        const ticket = tx
          .select({id: troubleTicketsTable.id})
          .from(troubleTicketsTable)
          .where(eq(troubleTicketsTable.id, event.ticketId))
          .get();
        if (O.isNone(userId) || ticket === undefined) {
          throw new InconsistentEventError(
            'Unable to +1 an unknown ticket or member'
          );
        }
        if (event.plusOne) {
          tx.insert(troubleTicketPlusOnesTable)
            .values({ticketId: event.ticketId, memberNumber: event.memberNumber})
            .onConflictDoNothing()
            .run();
        } else {
          tx.delete(troubleTicketPlusOnesTable)
            .where(
              and(
                eq(troubleTicketPlusOnesTable.ticketId, event.ticketId),
                inArray(
                  troubleTicketPlusOnesTable.memberNumber,
                  tx.select({number: memberNumbersTable.memberNumber})
                    .from(memberNumbersTable)
                    .where(eq(memberNumbersTable.userId, userId.value))
                )
              )
            )
            .run();
        }
        break;
      }
      case 'TroubleTicketPermissionSet': {
        const rows = tx
          .update(troubleTicketsTable)
          .set({permission: event.permission})
          .where(eq(troubleTicketsTable.id, event.ticketId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to set permission for unknown trouble ticket '${event.ticketId}'`
          );
        }
        recordTicketChange(tx, event, {
          permission: event.permission,
        });
        break;
      }
      case 'TroubleTicketTitleEdited': {
        const rows = tx
          .update(troubleTicketsTable)
          .set({title: event.title})
          .where(eq(troubleTicketsTable.id, event.ticketId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(
            `Unable to edit title of unknown trouble ticket '${event.ticketId}'`
          );
        }
        recordTicketChange(tx, event, {title: event.title});
        break;
      }
      case 'NotificationCreated': {
        tx.insert(notificationsTable)
          .values({
            id: event.id,
            title: event.title,
            message: event.message,
            bannerType: event.bannerType,
            linkUrl: event.linkUrl,
            linkLabel: event.linkLabel,
            dismissable: event.dismissable,
            expiresAt: event.expiresAt,
            targetAllOwners: event.targetAllOwners,
            emailMarkdown: event.emailMarkdown,
            emailSent: false,
            revoked: false,
            createdAt: event.recordedAt,
          })
          .onConflictDoNothing()
          .run();
        for (const areaId of event.targetAreaIds) {
          tx.insert(notificationAreaTargetsTable)
            .values({notificationId: event.id, areaId})
            .onConflictDoNothing()
            .run();
        }
        break;
      }
      case 'NotificationDismissed': {
        tx.insert(notificationDismissalsTable)
          .values({
            notificationId: event.notificationId,
            memberNumber: event.memberNumber,
          })
          .onConflictDoNothing()
          .run();
        break;
      }
      case 'NotificationRevoked': {
        tx.update(notificationsTable)
          .set({revoked: true})
          .where(eq(notificationsTable.id, event.notificationId))
          .run();
        break;
      }
      case 'NotificationEmailSent': {
        tx.update(notificationsTable)
          .set({emailSent: true})
          .where(eq(notificationsTable.id, event.notificationId))
          .run();
        break;
      }
      case 'PurchasingAreaCreated': {
        tx.insert(purchasingAreasTable)
          .values({
            id: event.id,
            name: event.name,
            yearlyBudgetPence: event.yearlyBudgetPence,
            smallPurchaseAmountPence: event.smallPurchaseAmountPence,
            active: event.active,
            createdAt: event.recordedAt,
          })
          .run();
        break;
      }
      case 'PurchasingAreaActivated':
      case 'PurchasingAreaDeactivated': {
        const rows = tx.update(purchasingAreasTable)
          .set({active: event.type === 'PurchasingAreaActivated'})
          .where(eq(purchasingAreasTable.id, event.purchasingAreaId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to change whether purchasing area ${event.purchasingAreaId} is active - unknown purchasing area`);
        }
        break;
      }
      case 'PurchasingAreaRemoved': {
        const id = event.purchasingAreaId;
        tx.delete(purchasingAreaAreasTable).where(eq(purchasingAreaAreasTable.purchasingAreaId, id)).run();
        tx.delete(purchasersTable).where(eq(purchasersTable.purchasingAreaId, id)).run();
        tx.delete(purchasingAreaYearBudgetsTable).where(eq(purchasingAreaYearBudgetsTable.purchasingAreaId, id)).run();
        tx.delete(purchasingAreaExtensionsTable).where(eq(purchasingAreaExtensionsTable.purchasingAreaId, id)).run();
        const rows = tx.delete(purchasingAreasTable).where(eq(purchasingAreasTable.id, id)).run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to remove purchasing area ${id} - unknown purchasing area`);
        }
        break;
      }
      case 'PurchasingAreaRenamed': {
        const rows = tx.update(purchasingAreasTable)
          .set({name: event.name})
          .where(eq(purchasingAreasTable.id, event.purchasingAreaId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to rename purchasing area ${event.purchasingAreaId} - unknown purchasing area`);
        }
        break;
      }
      case 'PurchasingAreaBudgetSet': {
        const rows = tx.update(purchasingAreasTable)
          .set({yearlyBudgetPence: event.yearlyBudgetPence})
          .where(eq(purchasingAreasTable.id, event.purchasingAreaId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to set budget of purchasing area ${event.purchasingAreaId} - unknown purchasing area`);
        }
        break;
      }
      case 'PurchasingAreaSmallRepairsAmountSet':
        // The small repairs amount was dropped with the 2027 budget system;
        // any set before then no longer means anything.
        break;
      case 'PurchasingAreaSmallPurchaseAmountSet': {
        const rows = tx.update(purchasingAreasTable)
          .set({smallPurchaseAmountPence: event.smallPurchaseAmountPence})
          .where(eq(purchasingAreasTable.id, event.purchasingAreaId))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to set small purchase amount of purchasing area ${event.purchasingAreaId} - unknown purchasing area`);
        }
        break;
      }
      case 'PurchasingAllowanceSet': {
        tx.insert(purchasingAllowancesTable)
          .values({
            fromBudgetYear: event.fromBudgetYear,
            allowancePerAreaPence: event.allowancePerAreaPence,
          })
          .onConflictDoUpdate({
            target: purchasingAllowancesTable.fromBudgetYear,
            set: {allowancePerAreaPence: event.allowancePerAreaPence},
          })
          .run();
        break;
      }
      case 'PurchasingAreaExtensionSet': {
        const forYear = (table: typeof purchasingAreaExtensionsTable | typeof purchasingAreaYearBudgetsTable) =>
          and(
            eq(table.purchasingAreaId, event.purchasingAreaId),
            eq(table.budgetYear, event.budgetYear)
          );
        // It takes over from a whole year's budget set the old way.
        tx.delete(purchasingAreaYearBudgetsTable).where(forYear(purchasingAreaYearBudgetsTable)).run();
        tx.delete(purchasingAreaExtensionsTable).where(forYear(purchasingAreaExtensionsTable)).run();
        if (event.extensionPence > 0) {
          tx.insert(purchasingAreaExtensionsTable)
            .values({
              purchasingAreaId: event.purchasingAreaId,
              budgetYear: event.budgetYear,
              extensionPence: event.extensionPence,
            })
            .run();
        }
        break;
      }
      case 'PurchasingAreaYearBudgetSet': {
        tx.insert(purchasingAreaYearBudgetsTable)
          .values({
            purchasingAreaId: event.purchasingAreaId,
            budgetYear: event.budgetYear,
            yearlyBudgetPence: event.yearlyBudgetPence,
          })
          .onConflictDoUpdate({
            target: [
              purchasingAreaYearBudgetsTable.purchasingAreaId,
              purchasingAreaYearBudgetsTable.budgetYear,
            ],
            set: {yearlyBudgetPence: event.yearlyBudgetPence},
          })
          .run();
        break;
      }
      case 'PurchasingAreaSpendRecorded': {
        tx.insert(purchasingAreaSpendTable)
          .values({
            id: event.id,
            purchasingAreaId: event.purchasingAreaId,
            budgetYear: event.budgetYear,
            amountPence: event.amountPence,
            description: event.description,
            kind: event.kind,
            recordedAt: event.recordedAt,
          })
          .run();
        break;
      }
      case 'PurchasingAreaSpendRemoved': {
        tx.delete(purchasingAreaSpendTable)
          .where(eq(purchasingAreaSpendTable.id, event.id))
          .run();
        break;
      }
      case 'AreaAssignedToPurchasingArea': {
        // An area belongs to at most one purchasing area, so assigning it
        // moves it.
        tx.insert(purchasingAreaAreasTable)
          .values({areaId: event.areaId, purchasingAreaId: event.purchasingAreaId})
          .onConflictDoUpdate({
            target: purchasingAreaAreasTable.areaId,
            set: {purchasingAreaId: event.purchasingAreaId},
          })
          .run();
        break;
      }
      case 'AreaUnassignedFromPurchasingArea': {
        tx.delete(purchasingAreaAreasTable)
          .where(
            and(
              eq(purchasingAreaAreasTable.areaId, event.areaId),
              eq(purchasingAreaAreasTable.purchasingAreaId, event.purchasingAreaId)
            )
          )
          .run();
        break;
      }
      case 'PurchaserAdded': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to add purchaser, unknown member number: '${event.memberNumber}'`);
        }
        tx.insert(purchasersTable)
          .values({
            purchasingAreaId: event.purchasingAreaId,
            userId: userId.value,
            addedAt: event.recordedAt,
          })
          .onConflictDoNothing()
          .run();
        break;
      }
      case 'PurchaserRemoved': {
        const userId = findUserIdByMemberNumber(tx)(event.memberNumber);
        if (O.isNone(userId)) {
          throw new InconsistentEventError(`Unable to remove purchaser, unknown member number: '${event.memberNumber}'`);
        }
        tx.delete(purchasersTable)
          .where(
            and(
              eq(purchasersTable.purchasingAreaId, event.purchasingAreaId),
              eq(purchasersTable.userId, userId.value)
            )
          )
          .run();
        break;
      }
      case 'PurchaseRequestSubmitted': {
        tx.insert(purchaseRequestsTable)
          .values({
            id: event.id,
            purchasingAreaId: event.purchasingAreaId,
            submittedByMemberNumber: event.submittedByMemberNumber,
            submittedAt: event.recordedAt,
            budgetYear: event.budgetYear,
            summary: event.summary,
            totalPence: event.totalPence,
            purchasesJson: JSON.stringify(event.purchases),
            justification: event.justification,
            isMemberPaidConsumable: event.isMemberPaidConsumable,
            // A request from before the type was asked is known to be
            // member-paid when it was a consumable; otherwise unknown.
            purchaseType:
              event.purchaseType ??
              (event.isMemberPaidConsumable ? 'member-paid' : null),
            affectedAreaIdsJson: JSON.stringify(event.affectedAreaIds),
            healthAndSafetyRisk: event.healthAndSafetyRisk,
            proposalJson:
              event.proposal === null ? null : JSON.stringify(event.proposal),
            status: event.boughtDirectly ? 'bought-directly' : 'awaiting-approval',
            outcome: event.outcome,
            approval: event.approval,
            outcomeReason: event.outcomeReason,
            yearlyBudgetPence: event.yearlyBudgetPence,
            spentThisYearPence: event.spentThisYearPence,
          })
          .run();
        break;
      }
      case 'PurchaseRequestApproved':
      case 'PurchaseRequestDeclined': {
        const rows = tx.update(purchaseRequestsTable)
          .set({
            status:
              event.type === 'PurchaseRequestDeclined'
                ? 'declined'
                : event.alsoBought
                  ? 'bought'
                  : 'approved',
            decidedAt: event.recordedAt,
            decidedByMemberNumber:
              event.actor.tag === 'user' ? event.actor.user.memberNumber : null,
            declineReason: event.type === 'PurchaseRequestDeclined' ? event.reason : null,
            approvalNote: event.type === 'PurchaseRequestApproved' ? event.note : null,
            ...(event.type === 'PurchaseRequestApproved' && event.alsoBought
              ? {
                  boughtAt: event.recordedAt,
                  boughtByMemberNumber:
                    event.actor.tag === 'user' ? event.actor.user.memberNumber : null,
                  actualCostPence: event.actualCostPence,
                }
              : {}),
          })
          .where(eq(purchaseRequestsTable.id, event.id))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to decide purchase request ${event.id} - unknown purchase request`);
        }
        break;
      }
      case 'PurchaseRequestCostCorrected': {
        const rows = tx.update(purchaseRequestsTable)
          .set({
            actualCostPence: event.actualCostPence,
            costCorrectedAt: event.recordedAt,
            costCorrectedByMemberNumber:
              event.actor.tag === 'user' ? event.actor.user.memberNumber : null,
          })
          .where(eq(purchaseRequestsTable.id, event.id))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to correct the cost of purchase request ${event.id} - unknown purchase request`);
        }
        break;
      }
      case 'PurchaseRequestBought': {
        const rows = tx.update(purchaseRequestsTable)
          .set({
            status: 'bought',
            boughtAt: event.recordedAt,
            boughtByMemberNumber:
              event.actor.tag === 'user' ? event.actor.user.memberNumber : null,
            actualCostPence: event.actualCostPence,
          })
          .where(eq(purchaseRequestsTable.id, event.id))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to mark purchase request ${event.id} bought - unknown purchase request`);
        }
        break;
      }
      case 'PurchaseRequestInvoiceSent': {
        const rows = tx.update(purchaseRequestsTable)
          .set({
            invoiceSentAt: event.recordedAt,
            invoiceSentByMemberNumber:
              event.actor.tag === 'user' ? event.actor.user.memberNumber : null,
          })
          .where(eq(purchaseRequestsTable.id, event.id))
          .run();
        if (rows.changes === 0) {
          throw new InconsistentEventError(`Unable to mark invoice sent for purchase request ${event.id} - unknown purchase request`);
        }
        break;
      }
      case 'PurchaseRequestReceiptUploaded': {
        const existing = tx
          .select({
            receiptsJson: purchaseRequestsTable.receiptsJson,
            invoiceSentAt: purchaseRequestsTable.invoiceSentAt,
            invoiceSentByMemberNumber:
              purchaseRequestsTable.invoiceSentByMemberNumber,
          })
          .from(purchaseRequestsTable)
          .where(eq(purchaseRequestsTable.id, event.id))
          .get();
        if (!existing) {
          throw new InconsistentEventError(`Unable to add receipts to purchase request ${event.id} - unknown purchase request`);
        }
        const uploadedByMemberNumber =
          event.actor.tag === 'user' ? event.actor.user.memberNumber : null;
        const receipts: ReadonlyArray<StoredPurchaseReceipt> = [
          ...(JSON.parse(existing.receiptsJson) as ReadonlyArray<StoredPurchaseReceipt>),
          ...event.files.map(file => ({
            ...file,
            uploadedAtMs: event.recordedAt.getTime(),
            uploadedByMemberNumber,
          })),
        ];
        // Uploading sends it on to the accountant, so it counts as sent if
        // nobody had already marked it.
        const firstSent = existing.invoiceSentAt === null;
        tx.update(purchaseRequestsTable)
          .set({
            receiptsJson: JSON.stringify(receipts),
            invoiceSentAt: firstSent ? event.recordedAt : existing.invoiceSentAt,
            invoiceSentByMemberNumber: firstSent
              ? uploadedByMemberNumber
              : existing.invoiceSentByMemberNumber,
          })
          .where(eq(purchaseRequestsTable.id, event.id))
          .run();
        break;
      }
      case 'PurchaseRequestNotificationSent': {
        tx.insert(purchaseRequestNotificationsTable)
          .values({
            notifiedEventIndex: event.notifiedEventIndex,
            requestId: event.requestId,
            recipientMemberNumbersJson: JSON.stringify(event.recipientMemberNumbers),
          })
          .onConflictDoNothing()
          .run();
        break;
      }
      case 'MailboxConversationArchived': {
        for (const gmailMessageId of event.gmailMessageIds) {
          tx.insert(mailboxArchivedMessagesTable)
            .values({
              gmailMessageId,
              reason: event.reason,
              archivedAt: event.recordedAt,
            })
            .onConflictDoNothing()
            .run();
        }
        break;
      }
      case 'MailboxConversationUnarchived': {
        if (event.gmailMessageIds.length > 0) {
          tx.delete(mailboxArchivedMessagesTable)
            .where(
              inArray(
                mailboxArchivedMessagesTable.gmailMessageId,
                event.gmailMessageIds
              )
            )
            .run();
        }
        break;
      }
      case 'EinkDisplayAssigned': {
        const equipment = tx
          .select({id: equipmentTable.id})
          .from(equipmentTable)
          .where(eq(equipmentTable.id, event.equipmentId))
          .get();
        if (!equipment) {
          throw new InconsistentEventError(
            `Unable to assign e-ink display ${event.displayNumber} - unknown equipment '${event.equipmentId}'`
          );
        }
        tx.insert(einkDisplaysTable)
          .values({
            displayNumber: event.displayNumber,
            equipmentId: event.equipmentId,
          })
          .onConflictDoUpdate({
            target: einkDisplaysTable.displayNumber,
            set: {equipmentId: event.equipmentId},
          })
          .run();
        break;
      }
      case 'EinkDisplayUnassigned': {
        tx.delete(einkDisplaysTable)
          .where(eq(einkDisplaysTable.displayNumber, event.displayNumber))
          .run();
        break;
      }
      case 'TrainingSessionScheduled': {
        tx.insert(trainingSessionsTable)
          .values({
            id: event.sessionId,
            equipmentId: event.equipmentId,
            trainerMemberNumber: event.trainerMemberNumber,
            startsAt: event.startsAt,
            endsAt: event.endsAt,
            spaces: event.spaces,
            description: event.description,
            signUpsCloseAt: signUpsCloseAt(
              event.startsAt,
              event.signUpsCloseHoursBefore
            ),
          })
          .onConflictDoNothing()
          .run();
        for (const memberNumber of event.attendees) {
          tx.insert(trainingSessionAttendeesTable)
            .values({
              sessionId: event.sessionId,
              memberNumber,
              bookedAt: event.recordedAt,
            })
            .onConflictDoNothing()
            .run();
        }
        break;
      }
      case 'TrainingSessionSignedUp': {
        tx.insert(trainingSessionAttendeesTable)
          .values({
            sessionId: event.sessionId,
            memberNumber: event.memberNumber,
            bookedAt: event.recordedAt,
          })
          .onConflictDoNothing()
          .run();
        break;
      }
      case 'TrainingSessionSignUpCancelled': {
        tx.delete(trainingSessionAttendeesTable)
          .where(
            and(
              eq(trainingSessionAttendeesTable.sessionId, event.sessionId),
              eq(trainingSessionAttendeesTable.memberNumber, event.memberNumber)
            )
          )
          .run();
        break;
      }
      case 'TrainingSessionCancelled': {
        // Who was booked stays, so they can be told.
        tx.update(trainingSessionsTable)
          .set({cancelledAt: event.recordedAt, cancelReason: event.reason})
          .where(eq(trainingSessionsTable.id, event.sessionId))
          .run();
        break;
      }
      case 'TrainingSessionNotificationSent': {
        tx.insert(trainingSessionNotificationsTable)
          .values({notifiedEventIndex: event.notifiedEventIndex})
          .onConflictDoNothing()
          .run();
        break;
      }
      case 'TrainingInterestExpressed': {
        tx.insert(trainingInterestTable)
          .values({
            equipmentId: event.equipmentId,
            memberNumber: event.memberNumber,
            firstExpressedAt: event.recordedAt,
            lastExpressedAt: event.recordedAt,
          })
          .onConflictDoUpdate({
            target: [
              trainingInterestTable.equipmentId,
              trainingInterestTable.memberNumber,
            ],
            set: {lastExpressedAt: event.recordedAt},
          })
          .run();
        break;
      }
      case 'EquipmentTrainingRequirementsSet': {
        tx.insert(equipmentTrainingRequirementsTable)
          .values({
            equipmentId: event.equipmentId,
            quizRequired: event.quizRequired,
          })
          .onConflictDoUpdate({
            target: equipmentTrainingRequirementsTable.equipmentId,
            set: {quizRequired: event.quizRequired},
          })
          .run();
        tx.delete(equipmentTrainingPrerequisitesTable)
          .where(
            eq(
              equipmentTrainingPrerequisitesTable.equipmentId,
              event.equipmentId
            )
          )
          .run();
        for (const prerequisiteEquipmentId of event.prerequisiteEquipmentIds) {
          tx.insert(equipmentTrainingPrerequisitesTable)
            .values({equipmentId: event.equipmentId, prerequisiteEquipmentId})
            .onConflictDoNothing()
            .run();
        }
        break;
      }
      default: {
        break;
      }
    }
  };

// One more trouble ticket notification sent to somebody. Counted so the
// first few can explain what this is and the rest need not.
const countNotificationEmail =
  (tx: DatabaseTransaction) =>
  (memberNumber: number): void => {
    tx.insert(memberNotificationEmailsTable)
      .values({memberNumber, sent: 1})
      .onConflictDoUpdate({
        target: [memberNotificationEmailsTable.memberNumber],
        set: {sent: sql`${memberNotificationEmailsTable.sent} + 1`},
      })
      .run();
  };

const _updateEventState = (tx: DatabaseTransaction, event: StoredDomainEvent) => tx.update(eventStateTable)
  .set({
    currentEventIndex: event.event_index
  })
  .run();


export function updateState (db: BetterSQLite3Database, logger: Logger, trackedEvent: true): (event: StoredDomainEvent) => void;
export function updateState (db: BetterSQLite3Database, logger: Logger, trackedEvent: false): (event: DomainEvent) => void;
export function updateState (db: BetterSQLite3Database, logger: Logger, trackedEvent: boolean) {
  // Update the state without updating the stored event state information
  // This should only be used for external information which isn't tracked within the main event stream.
  return (event: StoredDomainEvent) => {
    try {
      db.transaction(
        (tx: DatabaseTransaction) => {
          if (event.deletedAt === null) {
            _updateState(tx, event);
          } else if (event.type === 'TroubleTicketCreated') {
            // A deleted ticket must stay deleted: remember its rowHash so the
            // ingest dedup doesn't re-import the same cached sheet row as a
            // fresh event on the next sync cycle.
            tx.insert(deletedTroubleTicketRowHashesTable)
              .values({rowHash: event.rowHash})
              .onConflictDoNothing()
              .run();
          }
          if (trackedEvent) {
            _updateEventState(tx, event);
          }
        }
      )
    } catch (err) {
      // Errors related to an inconsistent event stream should not normally be fatal.
      // Instead they are logged as failed events which admins can check and workout why the record
      // is inconsistent.
      // This is better than just crashing because in most cases the inconsistency only affects a small part of the record.
      let reason: string | null = null;
      if (err instanceof InconsistentEventError) {
        reason = err.message;
      } else {
        // Do not gate on `instanceof Error`: a SqliteError can arrive from a
        // different vm realm (seen under `jest -i`, where the native addon is
        // cached process-wide and first-loaded in another context) where
        // instanceof fails. Duck-typing .code is safe here because
        // better-sqlite3 sets it unconditionally on every SqliteError, so the
        // classification is stable across realms. Note the
        // InconsistentEventError branch above keeps its instanceof check:
        // those errors are constructed by this module, so they stay
        // same-realm in practice.
        const errType = err as {code?: string} | null;
        const code = errType?.code ?? '';
        if (['SQLITE_CONSTRAINT_PRIMARYKEY', 'SQLITE_CONSTRAINT_FOREIGNKEY'].includes(code)) {
          reason = code;
        }
      }

      if (reason) {
        logger.error(err, 'Failed to update state \'%s\' with event %o', reason, event);
        db.transaction((tx: DatabaseTransaction) => {
          tx.insert(failedEventsTable)
            .values({
              eventId: event.event_id,
              eventIndex: event.event_index,
              eventType: event.type,
              error: reason,
              payload: event,
            })
            .onConflictDoNothing()
            .run();
          if (trackedEvent) {
            _updateEventState(tx, event);
          }
        });        
        return;
      }
      throw err;
    }
  }
};
