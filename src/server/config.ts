export const config = {
  port: Number(process.env.SERVER_PORT ?? 3000),
  bookingsFile: process.env.BOOKINGS_FILE ?? "data/bookings.json",
};
