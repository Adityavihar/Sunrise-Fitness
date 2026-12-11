const User = require('../models/User');

/**
 * Automatically update any 'active' member whose membershipExpiry has passed to 'expired'.
 */
const syncExpiredMemberships = async () => {
  const now = new Date();
  await User.updateMany(
    {
      role: 'member',
      membershipStatus: 'active',
      membershipExpiry: { $ne: null, $lt: now }
    },
    {
      $set: { membershipStatus: 'expired' }
    }
  );
};

module.exports = {
  syncExpiredMemberships
};
