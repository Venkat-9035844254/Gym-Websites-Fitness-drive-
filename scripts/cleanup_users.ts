import { PrismaClient } from "@prisma/client";
import fs from "fs";
import path from "path";

const prisma = new PrismaClient();

const KEEP_EMAILS = [
  "chetan@fitnessdrive.com",
  "venki@fitnessdrive.com",
  "gaviprakash@fitnessdrive.com",
  "harsha@fitnessdrive.com",
  "shivu@fitnessdrive.com",
  "rahul@example.com",
];

async function main() {
  console.log("==================================================");
  console.log("   CLEANING UP NON-SEEDED USER ACCOUNTS");
  console.log("==================================================");

  const allUsers = await prisma.user.findMany({
    include: {
      memberProfile: { select: { id: true } },
      trainerProfile: { select: { id: true } },
    },
  });

  const keepSet = new Set(KEEP_EMAILS.map((e) => e.toLowerCase()));
  const usersToDelete = allUsers.filter(
    (u) => !keepSet.has(u.email.trim().toLowerCase())
  );

  if (usersToDelete.length === 0) {
    console.log("No extra users found in database. Only the 6 seeded users remain.");
  } else {
    console.log(`Found ${usersToDelete.length} user(s) to delete:`);
    usersToDelete.forEach((u) => console.log(`  - ${u.email} (${u.role}, ID: ${u.id})`));

    const userIds = usersToDelete.map((u) => u.id);
    const memberIds = usersToDelete
      .map((u) => u.memberProfile?.id)
      .filter((id): id is string => Boolean(id));
    const trainerIds = usersToDelete
      .map((u) => u.trainerProfile?.id)
      .filter((id): id is string => Boolean(id));

    await prisma.$transaction(async (tx) => {
      // 1. Clear trainer assignments on remaining member profiles if pointing to deleted trainers
      if (trainerIds.length > 0) {
        await tx.memberProfile.updateMany({
          where: { assignedTrainerId: { in: trainerIds } },
          data: { assignedTrainerId: null },
        });

        const trainerWorkoutPlans = await tx.workoutPlan.findMany({
          where: { trainerId: { in: trainerIds } },
          select: { id: true },
        });
        const trainerWorkoutPlanIds = trainerWorkoutPlans.map((p) => p.id);

        if (trainerWorkoutPlanIds.length > 0) {
          await tx.workoutProgress.deleteMany({
            where: { workoutPlanId: { in: trainerWorkoutPlanIds } },
          });
          await tx.workoutPlan.deleteMany({
            where: { id: { in: trainerWorkoutPlanIds } },
          });
        }

        await tx.nutritionPlan.deleteMany({
          where: { trainerId: { in: trainerIds } },
        });
        await tx.class.deleteMany({
          where: { trainerId: { in: trainerIds } },
        });
      }

      // 2. Delete pass, verification requests, invoices, refunds, payments, orders for deleted users/members
      if (memberIds.length > 0) {
        await tx.membershipPass.deleteMany({
          where: { memberId: { in: memberIds } },
        });
      }

      await tx.verificationRequest.deleteMany({
        where: {
          OR: [
            { userId: { in: userIds } },
            ...(memberIds.length > 0 ? [{ memberId: { in: memberIds } }] : []),
          ],
        },
      });

      await tx.invoice.deleteMany({
        where: { userId: { in: userIds } },
      });

      await tx.refund.deleteMany({
        where: { userId: { in: userIds } },
      });

      await tx.payment.deleteMany({
        where: { userId: { in: userIds } },
      });

      await tx.order.deleteMany({
        where: { userId: { in: userIds } },
      });

      if (memberIds.length > 0) {
        await tx.membership.deleteMany({
          where: { memberId: { in: memberIds } },
        });
      }

      // 3. Unlink audit logs instead of failing FK
      await tx.auditLog.deleteMany({
        where: { userId: { in: userIds } },
      });

      // 4. Delete the users (cascades MemberProfile, TrainerProfile, StaffProfile, Notification, etc.)
      const deleted = await tx.user.deleteMany({
        where: { id: { in: userIds } },
      });

      console.log(`\nSuccessfully deleted ${deleted.count} user(s) and their related records from SQLite DB.`);
    });
  }

  // Also clean /tmp/apex_registered_users.json fallback file if it exists
  const tmpFile = path.join("/tmp", "apex_registered_users.json");
  if (fs.existsSync(tmpFile)) {
    try {
      const raw = fs.readFileSync(tmpFile, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const filtered = parsed.filter(
          (u: any) => u?.email && KEEP_EMAILS.includes(u.email.toLowerCase())
        );
        fs.writeFileSync(tmpFile, JSON.stringify(filtered, null, 2), "utf-8");
        console.log(`Cleaned ${tmpFile} fallback store.`);
      }
    } catch (err) {
      console.warn("Warning cleaning /tmp store:", err);
    }
  }

  // Show remaining users
  const remaining = await prisma.user.findMany({
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, email: true, role: true },
  });
  console.log(`\nRemaining Users (${remaining.length}):`);
  remaining.forEach((u) => console.log(`  - [${u.role}] ${u.name} (${u.email})`));
}

main()
  .catch((err) => {
    console.error("Cleanup error:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
