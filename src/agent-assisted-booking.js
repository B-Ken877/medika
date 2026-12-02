/**
 * Agent-assisted booking — the SHARED consultation-creation contract for both
 * payment methods of agent_payment_requests (migrations 017 + 018):
 *  - member_device: the member confirms the simulated MonCash popup on their
 *    own device (routes/assist.js);
 *  - manual_external (issue #151 Phase 1): the supervisor independently
 *    verified the manually recorded MonCash transaction reference and the
 *    agent/supervisor finalizes the booking (routes/agent.js).
 *
 * Either way, a consultation is created FOR THE MEMBER only after the
 * request's payment is server-trusted, and the same invariants apply:
 * one-active-consultation per patient AND per doctor (issue #60), payment
 * consumed by exactly one consultation (UNIQUE referees), agent-captured
 * intake carried over, session linked, post-commit routing that never turns
 * a persisted booking into a 500 (issue #79), and realtime + durable
 * notifications to both sides.
 */
'use strict';

const { v4: uuidv4 } = require('uuid');
const ops = require('./repos/agent-ops');
const consultationsRepo = require('./repos/consultations');
const paymentsRepo = require('./repos/payments');
const paymentRequestsRepo = require('./repos/agent-payment-requests');
const specialtiesRepo = require('./repos/specialties');
const consultLifecycle = require('./consultation-lifecycle');
const notifications = require('./notifications/emit');

/**
 * Create the consultation a verified payment request has paid for.
 *
 * Params: request (agent_payment_requests row), session (agent_sessions row,
 * nullable), paymentRow (payments row, already PAID), patient (users row),
 * actorId (who triggered the finalization — the member or an agent),
 * hub (realtime hub, nullable).
 *
 * Returns { ok:true, consultationId, routed } on success,
 *         { ok:false, status, body } on a typed, recoverable refusal — the
 *         caller answers the HTTP response directly. A refusal NEVER loses
 *         the payment state: PAID rows stay PAID for reconciliation.
 */
async function finalizeBookingFromPaymentRequest({ request, session, paymentRow, patient, actorId, hub }) {
  // The server, not the client, owns the price: the paid amount must still
  // cover the CURRENT specialty price at finalization time.
  const price = await specialtiesRepo.priceFor(request.specialty);
  if (price && paymentRow.amount < price) {
    return { ok: false, status: 409, body: { error: `Montant paye insuffisant (requis: ${price} HTG)` } };
  }

  const existingActive = await consultationsRepo.findActiveForPatient(request.patient_id);
  if (existingActive) {
    // Payment trusted but the member already has a blocking consultation.
    // The request keeps its state so the agent can resolve it deliberately;
    // the PAID payment is kept for reconciliation — never silently consumed.
    if (session) {
      await ops.recordEvent({ sessionId: session.id, eventType: 'payment_conflict', actorId, metadata: { requestId: request.id, existingId: existingActive.id } });
    }
    return { ok: false, status: 409, body: {
      error: 'Ou gen deja yon konsiltasyon aktif. Fini oswa tann li anvan w kreye yon lòt.',
      existing_id: existingActive.id, existing_status: existingActive.status,
    } };
  }
  if (request.doctor_id) {
    const doctorActive = await consultationsRepo.findActiveForDoctor(request.doctor_id);
    if (doctorActive) {
      if (session) {
        await ops.recordEvent({ sessionId: session.id, eventType: 'payment_conflict', actorId, metadata: { requestId: request.id, existingId: doctorActive.id, scope: 'doctor' } });
      }
      return { ok: false, status: 409, body: {
        error: 'Doktè sa a okipe deja yon konsiltasyon. Chwazi yon lòt doktè oswa eseye pi ta.',
        existing_id: doctorActive.id,
      } };
    }
  }

  const description = String((session && session.intake_description) || '').trim();
  const urgencyLevel = (session && session.urgency_level) || 'Moyenne';
  const specialty = request.specialty;
  const id = 'cons_' + uuidv4().substring(0, 8);

  let consultation;
  try {
    consultation = await consultationsRepo.create({
      id,
      patient_id: request.patient_id,
      patient_name: patient.name,
      patient_age: typeof patient.age === 'number' ? patient.age : (parseInt(patient.age, 10) || null),
      doctor_id: request.doctor_id || null,
      description,
      specialty_needed: specialty,
      urgency_level: urgencyLevel,
      ai_summary: '',
      ai_explanation: '',
      channel: 'AGENT', // migration 016 column — distinguish agent-assisted bookings
    });
  } catch (err) {
    // The partial unique indexes are the authoritative referee (issue #60):
    // a concurrent creation won the patient's slot — typed 409, never a 500.
    if (err && err.code === '23505') {
      const winner = await consultationsRepo.findActiveForPatient(request.patient_id);
      if (winner) {
        return { ok: false, status: 409, body: {
          error: 'Ou gen deja yon konsiltasyon aktif. Fini oswa tann li anvan w kreye yon lòt.',
          existing_id: winner.id, existing_status: winner.status,
        } };
      }
      return { ok: false, status: 409, body: { error: 'Ou gen deja yon konsiltasyon aktif.' } };
    }
    throw err;
  }

  const attached = await paymentsRepo.attachToConsultation(paymentRow.id, id);
  if (!attached) {
    // Lost the attach race → the payment already bought another consultation.
    // Remove the duplicate and replay the winner (issue #40 semantics).
    await consultationsRepo.adminDelete(id);
    const winner = await paymentsRepo.findByOrderId(paymentRow.order_id);
    if (winner && winner.consultation_id) {
      const existing = await consultationsRepo.findById(winner.consultation_id);
      if (existing && existing.patient_id === request.patient_id) {
        if (request.payment_method === 'manual_external') {
          await paymentRequestsRepo.markPaidManual(request.id, { consultationId: winner.consultation_id });
        } else {
          await paymentRequestsRepo.markPaid(request.id, { consultationId: winner.consultation_id, paidPhone: request.paid_phone });
        }
        return { ok: true, consultationId: winner.consultation_id, routed: null, replayed: true };
      }
    }
    return { ok: false, status: 409, body: { error: 'Peman an deja itilize pou yon lòt konsiltasyon' } };
  }

  if (request.payment_method === 'manual_external') {
    await paymentRequestsRepo.markPaidManual(request.id, { consultationId: id });
  } else {
    await paymentRequestsRepo.markPaid(request.id, { consultationId: id, paidPhone: request.paid_phone });
  }

  // Link the assistance session — same contract as the patient-driven
  // link-consultation endpoint — and append the audit trail.
  if (session) {
    await ops.updateSession(session.id, {
      consultation_id: id,
      chosen_doctor_id: request.doctor_id || session.chosen_doctor_id,
      specialty,
    });
    await ops.recordEvent({ sessionId: session.id, eventType: 'consultation_linked', actorId, metadata: { consultationId: id, specialty, viaPaymentRequest: request.id } });
  }

  // Same post-commit routing contract as the manual path (issue #79): a
  // routing failure must NEVER turn the persisted booking into a 500.
  let routed;
  try {
    routed = await consultLifecycle.routeNewConsultation(consultation, { patientChoiceDoctorId: request.doctor_id || null });
  } catch (routingErr) {
    console.error('[agent-assisted-booking] routing failed:', id, routingErr.code || routingErr.constructor?.name);
    try {
      routed = await consultLifecycle.parkInWaiting(id);
    } catch (parkErr) {
      console.error('[agent-assisted-booking] waiting fallback failed:', id, parkErr.code || parkErr.constructor?.name);
      routed = { consultation, waiting: true, events: [] };
    }
  }

  if (hub) {
    const newNotif = { type: 'consultation:new', id, patientName: patient.name, description, specialtyNeeded: specialty, urgencyLevel };
    hub.publishToUser(request.patient_id, newNotif);
    hub.publishToUser(request.patient_id, { type: 'payment:confirmed', requestId: request.id, consultationId: id });
    if (routed.offeredTo) hub.publishToUser(routed.offeredTo.id, newNotif);
    if (session && session.agent_id) {
      hub.publishToUser(session.agent_id, { type: 'agent:session-update', sessionId: session.id, consultationId: id, paymentRequestId: request.id, paid: true });
    }
  }
  notifications.emit({
    userId: request.patient_id,
    eventType: 'payment:confirmed',
    idempotencyKey: `payment-request:${request.id}:confirmed`,
    ...notifications.COPY.paymentConfirmed,
  }).catch(() => {});
  notifications.emit({
    userId: request.patient_id,
    eventType: 'consultation:submitted',
    idempotencyKey: `consultation:${id}:submitted`,
    ...notifications.COPY.consultationSubmitted,
  }).catch(() => {});
  if (routed.offeredTo) {
    notifications.emit({
      userId: routed.offeredTo.id,
      eventType: 'consultation:offer',
      idempotencyKey: `consultation:${id}:offer:${routed.offeredTo.id}`,
      ...notifications.COPY.consultationOffer,
    }).catch(() => {});
  }

  return { ok: true, consultationId: id, routed, replayed: false };
}

module.exports = { finalizeBookingFromPaymentRequest };
