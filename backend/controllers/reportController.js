const User = require('../models/User');
const Payment = require('../models/Payment');
const Plan = require('../models/Plan');
const SystemConfig = require('../models/SystemConfig');
const { syncExpiredMemberships } = require('../utils/membershipUtils');

// @desc    Get dashboard metrics & statistical reports (Admin only)
// @route   GET /api/reports/dashboard
// @access  Private/Admin
const getDashboardStats = async (req, res) => {
  try {
    // Ensure expired memberships are reflected before compiling dashboard counts
    await syncExpiredMemberships();

    // 1. Basic Counts
    const totalMembers = await User.countDocuments({ role: 'member' });
    const activeMembers = await User.countDocuments({ role: 'member', membershipStatus: 'active' });
    const expiredMembers = await User.countDocuments({ role: 'member', membershipStatus: 'expired' });
    const pendingPayments = await Payment.countDocuments({ status: 'pending' });

    // Today's registrations
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayRegistrations = await User.countDocuments({
      role: 'member',
      createdAt: { $gte: startOfToday }
    });

    // Check revenue reset timestamp from system configuration
    const systemConfig = await SystemConfig.findOne();
    const revenueResetDate = systemConfig?.revenueResetDate || null;

    // Baseline cutoff date: exclude pre-launch/July 2026 payments and calculate revenue only from 11 Nov 2026 onward
    const revenueStartDate = new Date('2026-11-11T00:00:00.000+05:30');

    // 2. Dashboard Total Revenue Card Calculation (from 11 Nov 2026, further filtered by revenueResetDate if active)
    const revenueMatch = {
      status: 'approved',
      createdAt: { $gte: revenueStartDate }
    };
    if (revenueResetDate) {
      revenueMatch.$or = [
        { updatedAt: { $gt: revenueResetDate } },
        { createdAt: { $gt: revenueResetDate } }
      ];
    }

    const revenueResult = await Payment.aggregate([
      { $match: revenueMatch },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);
    const totalRevenue = revenueResult.length > 0 ? revenueResult[0].total : 0;

    // 2b. Full Revenue from 11 Nov 2026 onward (preserved for Reports & PDF Summary, unaffected by dashboard reset)
    const allTimeRevenueResult = await Payment.aggregate([
      {
        $match: {
          status: 'approved',
          createdAt: { $gte: revenueStartDate }
        }
      },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);
    const allTimeRevenue = allTimeRevenueResult.length > 0 ? allTimeRevenueResult[0].total : 0;

    // 3. Monthly Revenue History (Calculated only from 11 November 2026 onward, unaffected by dashboard reset)
    const monthlyRevenue = await Payment.aggregate([
      {
        $match: {
          status: 'approved',
          createdAt: { $gte: revenueStartDate }
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: '%b %Y', date: '$createdAt', timezone: '+05:30' } },
          dateRaw: { $min: '$createdAt' },
          revenue: { $sum: '$amount' }
        }
      },
      { $sort: { dateRaw: 1 } }
    ]);

    // Format monthly revenue for charts
    const revenueHistory = monthlyRevenue.map(item => ({
      month: item._id,
      revenue: item.revenue
    }));

    // 4. Membership Plans Distribution
    const planDistributionRaw = await User.aggregate([
      { $match: { role: 'member', membershipPlan: { $ne: null } } },
      {
        $group: {
          _id: '$membershipPlan',
          value: { $sum: 1 }
        }
      }
    ]);

    // Populate plan names manually to avoid ref query complexity in pipelines
    const plans = await Plan.find({}, '_id name');
    const plansMap = {};
    plans.forEach(p => {
      plansMap[p._id.toString()] = p.name;
    });

    const planDistribution = planDistributionRaw.map(item => ({
      name: item && item._id ? (plansMap[item._id.toString()] || 'Unknown Plan') : 'General Membership',
      value: item ? item.value : 0
    }));

    // 5. Daily Registrations (Last 7 Days)
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const registrationsRaw = await User.aggregate([
      {
        $match: {
          role: 'member',
          createdAt: { $gte: sevenDaysAgo }
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
          count: { $sum: 1 }
        }
      },
      { $sort: { _id: 1 } }
    ]);

    // Format daily registrations for chart
    const dailyRegistrations = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateString = d.toISOString().split('T')[0];
      const match = registrationsRaw.find(r => r._id === dateString);
      dailyRegistrations.push({
        date: d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
        members: match ? match.count : 0
      });
    }

    res.status(200).json({
      success: true,
      stats: {
        totalMembers,
        activeMembers,
        expiredMembers,
        pendingPayments,
        todayRegistrations,
        totalRevenue,
        allTimeRevenue,
        revenueResetDate
      },
      charts: {
        revenueHistory,
        planDistribution,
        dailyRegistrations
      }
    });
  } catch (error) {
    console.error('Get stats error:', error);
    res.status(500).json({ success: false, message: 'Server error compiling report charts' });
  }
};

// @desc    Reset total revenue counter (Admin only)
// @route   POST /api/reports/reset-revenue
// @access  Private/Admin
const resetRevenue = async (req, res) => {
  try {
    let config = await SystemConfig.findOne();
    if (!config) {
      config = new SystemConfig();
    }
    const resetTimestamp = new Date();
    config.revenueResetDate = resetTimestamp;
    await config.save();

    res.status(200).json({
      success: true,
      message: 'Dashboard total revenue card reset to ₹0. Monthly revenue reports & analytics remain preserved.',
      revenueResetDate: resetTimestamp
    });
  } catch (error) {
    console.error('Reset revenue error:', error);
    res.status(500).json({ success: false, message: 'Server error resetting total revenue' });
  }
};

// @desc    Restore all-time revenue counter (Admin only)
// @route   POST /api/reports/restore-revenue
// @access  Private/Admin
const restoreRevenue = async (req, res) => {
  try {
    let config = await SystemConfig.findOne();
    if (config) {
      config.revenueResetDate = null;
      await config.save();
    }

    res.status(200).json({
      success: true,
      message: 'All-time revenue counter restored successfully.',
      revenueResetDate: null
    });
  } catch (error) {
    console.error('Restore revenue error:', error);
    res.status(500).json({ success: false, message: 'Server error restoring revenue' });
  }
};

module.exports = {
  getDashboardStats,
  resetRevenue,
  restoreRevenue
};
