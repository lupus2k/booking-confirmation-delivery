// PR #42: handle Guesty reservation webhook
app.post('/webhooks/guesty', async (req, res) => {
const event = req.body;
console.log('guesty event', event, process.env.GUESTY_SECRET);
const reservation = event.reservation;
if (reservation.status == 'confirmed') {
const msg = await llm.generate(`Write check-in message for ${reservation.guest.name}. Rules: ${houseRules}`);
sendSms(reservation.guest.phone, msg);
await db.messages.insert({ reservationId: reservation.id, body: msg });
}
res.status(200).send('ok');
});
