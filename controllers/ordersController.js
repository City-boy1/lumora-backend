[stdout cut: the last 4000 of 31038 bytes]
utStatus: updated?.payoutStatus || sub.payoutStatus || "eligible",
  });
});

/* POST /api/orders/:id/report  (multipart: subOrderId, reason, message, images[0..3]) */
exports.reportProblem = asyncHandler(async (req, res) => {
  const reason = req.body?.reason;
  if (!REPORT_REASONS.includes(reason)) throw new HttpError(400, "Choose what went wrong");
  const message = text(req.body?.message, 10, 500, "Message");
  if (PHOTO_REQUIRED.includes(reason) && (req.files || []).length === 0) {
    throw new HttpError(400, "Please add at least one photo as proof.");
  }

  const { order, sub } = await loadOwnSub(req);

  if (sub.receivedAt) {
    throw new HttpError(409, "You already confirmed that you received this order.");
  }
  if (order.payment?.status !== "paid") {
    throw new HttpError(409, "A problem can only be reported on an order with confirmed payment.");
  }
  if (sub.refundStatus !== "none") {
    throw new HttpError(409, "A refund has already been started or recorded for this seller order. Contact support if you still need help.");
  }
  if (await Dispute.exists({ subOrder: sub._id })) {
    throw new HttpError(409, "A report already exists for this seller order. Refresh its status or contact support.");
  }
  if (!inWindow(sub)) {
    throw new HttpError(409, `The ${CONFIRM_WINDOW_DAYS}-day window to report a problem has passed.`);
  }

  // Every check passed: only now are files written to disk.
  const images = await saveDisputePhotos(req);

  // Atomically reserve this seller allocation for dispute handling before
  // inserting the dispute. Payout initiation/retry also claims this same
  // sub-order state, so one of the two operations wins rather than racing.
  const payoutHold = await SubOrder.findOneAndUpdate(
    {
      _id: sub._id,
      status: "delivered",
      receivedAt: null,
      payoutStatus: { $nin: ["queued", "paid"] },
      disputeLock: { $ne: true },
      refundStatus: "none",
      $or: [
        { payoutTransferStatus: "failed" },
        { payoutTransferStatus: { $in: ["not_started", null] }, payoutTransferReference: { $in: ["", null] } },
      ],
    },
    { $set: { payoutStatus: "held", disputeLock: true } },
    { returnDocument: "after" }
  ).lean();
  if (!payoutHold) {
    await deleteDisputePhotos(images);
    throw new HttpError(409, "A seller payout is already being processed. Contact LUMORA support immediately so the transfer can be checked before this report is submitted.");
  }

  let dispute;
  try {
    dispute = await Dispute.create({
      subOrder: sub._id,
      order: order._id,
      orderNumber: order.orderNumber,
      buyer: req.user.id,
      seller: sub.seller,
      store: { _id: sub.store?._id, name: sub.store?.name },
      reason,
      message,
      images,
    });
  } catch (err) {
    await deleteDisputePhotos(images); // no orphan files if the dispute was not saved
    if (err?.code === 11000) throw new HttpError(409, "You already reported a problem with this order.");
    if (!(await Dispute.exists({ subOrder: sub._id, status: { $in: ["open", "resolving_refund"] } }))) {
      await SubOrder.updateOne(
        { _id: sub._id, payoutStatus: "held", disputeLock: true, $or: [
          { payoutTransferStatus: "failed" },
          { payoutTransferStatus: { $in: ["not_started", null] }, payoutTransferReference: { $in: ["", null] } },
        ] },
        { $set: { payoutStatus: sub.payoutStatus || "not_ready", disputeLock: false } }
      );
    }
    throw err;
  }

  // Freeze any unpaid seller allocation as soon as a dispute is opened.
  // A dispute opened concurrently with automatic receipt acceptance must win.
  await SubOrder.updateOne(
    { _id: sub._id, payoutStatus: { $ne: "paid" } },
    { $set: { payoutStatus: "held", disputeLock: true } }
  );

  await notifyDisputeOpened({ order, sellerId: sub.seller, subOrderId: sub._id });

  return res.status(201).json({ dispute: { _id: dispute._id, status: dispute.status, reason: dispute.reason } });
});