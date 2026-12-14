'use strict';

jest.mock('../../models', () => ({
  User: {
    bulkWrite: jest.fn(),
    findById: jest.fn(),
    updateMany: jest.fn(),
  },
}));

jest.mock('../../utils/logger', () => ({
  logger: {
    error: jest.fn(),
    info: jest.fn(),
  },
}));

const { User } = require('../../models');
const pushController = require('../push.controller');

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

afterEach(() => {
  jest.clearAllMocks();
});

describe('push subscription', () => {
  test('registers a token with one bulk database operation', async () => {
    const user = { _id: 'user-1', name: 'Test User', phone: '1000' };
    const req = { user, body: { token: 'device-token' } };
    const res = response();
    User.bulkWrite.mockResolvedValue({ modifiedCount: 2 });

    await pushController.subscribe(req, res);

    expect(User.bulkWrite).toHaveBeenCalledTimes(1);
    expect(User.bulkWrite).toHaveBeenCalledWith([
      {
        updateMany: {
          filter: { _id: { $ne: user._id }, fcmTokens: 'device-token' },
          update: { $pull: { fcmTokens: 'device-token' } },
        },
      },
      {
        updateOne: {
          filter: { _id: user._id },
          update: { $addToSet: { fcmTokens: 'device-token' } },
        },
      },
    ]);
    expect(User.findById).not.toHaveBeenCalled();
    expect(User.updateMany).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual({
      success: true,
      message: 'FCM registration token saved successfully',
    });
  });

  test('rejects an invalid token before accessing the database', async () => {
    const res = response();

    await pushController.subscribe({ user: { _id: 'user-1' }, body: {} }, res);

    expect(res.statusCode).toBe(400);
    expect(User.bulkWrite).not.toHaveBeenCalled();
  });
});
