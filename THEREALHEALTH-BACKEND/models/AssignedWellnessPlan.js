
const mongoose = require('mongoose');

const schema = new mongoose.Schema(
  {
    userId: {
      type: String,
      ref: 'User',
      required: true,
      index: true,
    },

    familyMemberId: {
      type: String,
      default: 'self',
      required: true,
    },

    purchaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'WellnessPurchase',
      required: true,
      unique: true,
    },

    programId: {
      type: String,
      required: true,
    },

    programName: {
      type: String,
      required: true,
    },

    status: {
      type: String,
      enum: ['draft', 'active', 'completed', 'cancelled'],
      default: 'draft',
    },

    startDate: Date,
    endDate: Date,

    duration: {
      type: String,
      default: '',
    },

    healthConcern: String,
    personalisedGoal: String,
    doctorNotes: String,
    planInstructions: String,
    precautions: String,
    followUpNotes: String,
    lifestyleGuidance: {
      activity: String,
      walking: String,
      yoga: String,
      hydration: String,
      sleep: String,
      stressManagement: String,
      routine: String,
    },
    draft: mongoose.Schema.Types.Mixed,

    currentWeek: {
      type: Number,
      default: 1,
      min: 1,
    },

    weeks: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },

    recipes: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },

    instructions: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },

    progress: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },

    appointments: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },

    assignedBy: {
      type: String,
      default: '',
    },

    assignedAt: Date,
  },
  { timestamps: true }
);

schema.index(
  { userId: 1, familyMemberId: 1, status: 1 },
  { name: 'user_member_plan_status' }
);

module.exports = mongoose.model('AssignedWellnessPlan', schema);
