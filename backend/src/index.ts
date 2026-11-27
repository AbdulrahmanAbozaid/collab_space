import app from "./config/app";
import { config } from "dotenv";
import connection from "./config/database";
import { startCollabServer, stopCollabServer, stopCollabServer } from "./collab/collabServer";
import mongoose from "mongoose";

config();

const port = process.env.PORT || 3000;

process.on("uncaughtException", (error: Error) => {
  console.error("Uncaught Exception:", error);
  // process.exit(1);
});

await connection();

await startCollabServer();

// Listen for termination signals
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await stopCollabServer();
    await mongoose.connection.close().catch(closeErr => {
      console.error('Error closing connection:', closeErr);
    });
    process.exit(0); // intentional shutdown, not an error
  });
}
app.listen(port, () => {
  console.log(`[server]: Server is running on port ${port}`);
});
