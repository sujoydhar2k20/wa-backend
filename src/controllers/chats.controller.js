const mongoose = require('mongoose');
const { Chat, Message, ChatActivity, ProductReplyLog, BotExecution, BotFlow } = require('../models');
const { getIO } = require('../websocket/socket.server');
const { logger } = require('../utils/logger');

const { escapeRegex, phoneSearchTerm } = require('../utils/regex');
async function list(req, res, next) {
    try {
        const {
            page = 1, limit = 20, wabaId, status, assignedTo, tag, tags, tagId, isUnread, isWaiting, source, adId
        } = req.query;
        const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);
        // Chats folded into another chat of the same customer (phone + WhatsApp user ID) are hidden.
        const filter = { mergedInto: null };
        if (wabaId) filter.wabaId = wabaId;
        if (status) filter.status = status;
        const filterTag = tag || tags || tagId;
        if (filterTag) filter.tags = filterTag;
        if (isUnread !== undefined) filter.isUnread = isUnread === 'true';
        // Customers who came from a Click-to-WhatsApp ad (any, or one ad/post id).
        if (adId) filter.$and = [...(filter.$and || []), { $or: [{ 'firstReferral.sourceId': String(adId) }, { 'lastReferral.sourceId': String(adId) }] }];
        else if (source === 'ad') filter['firstReferral.receivedAt'] = { $exists: true };
        if (isWaiting === 'true') {
            filter.$or = [
                { lastStaffMessageAt: null },
                { $expr: { $gt: ['$lastCustomerMessageAt', '$lastStaffMessageAt'] } }
            ];
            // Usually waiting only applies to open chats
            if (!status) filter.status = { $ne: 'closed' };
        }

        // Staff can only see chats assigned to them (enforced server-side)
        if (req.user.role === 'staff') {
            filter.assignedTo = req.user._id;
        } else if (assignedTo) {
            filter.assignedTo = assignedTo === 'null' ? null : assignedTo;
        }

        const [chats, total] = await Promise.all([
            Chat.find(filter)
                .sort({ lastMessageAt: -1 })
                .skip(skip)
                .limit(parseInt(limit, 10))
                .populate('contactId', 'name nameOnWhatsApp nickname username bsuid profilePicture isOptedOut isBlocked remoteBlock')
                .populate('assignedTo', 'name phone')
                .populate('wabaId', 'businessName phoneNumbers')
                .populate('tags', 'name color'),
            Chat.countDocuments(filter),
        ]);
        res.json({ data: chats, total, page: parseInt(page, 10), limit: parseInt(limit, 10) });
    } catch (e) {
        next(e);
    }
}

async function search(req, res, next) {
    try {
        const { q, page = 1, limit = 20, wabaId } = req.query;
        if (!q) return res.status(400).json({ success: false, message: 'Query param q is required' });

        const { Contact } = require('../models');
        const parsedLimit = parseInt(limit, 10);
        const skip = (parseInt(page, 10) - 1) * parsedLimit;

        // Build access filter for staff restriction & wabaId
        const accessFilter = { mergedInto: null };
        if (wabaId) accessFilter.wabaId = wabaId;
        if (req.user.role === 'staff') {
            accessFilter.assignedTo = req.user._id;
        }

        const safeQ = escapeRegex(q);
        const phoneQ = phoneSearchTerm(q);

        // 1. Find contacts matching by name or nickname
        const matchingContacts = await Contact.find(
            { $or: [
                { name: { $regex: safeQ, $options: 'i' } },
                { nickname: { $regex: safeQ, $options: 'i' } },
                { phoneNumber: { $regex: phoneQ, $options: 'i' } },
                { waId: { $regex: phoneQ, $options: 'i' } },
                { nameOnWhatsApp: { $regex: safeQ, $options: 'i' } },
                // WhatsApp username (with or without "@") and business-scoped user ID
                { username: { $regex: escapeRegex(String(q).replace(/^@/, '')), $options: 'i' } },
                { bsuid: { $regex: safeQ, $options: 'i' } }
            ]},
            { _id: 1, name: 1, nickname: 1 }
        );
        const contactMap = {};
        matchingContacts.forEach(c => { contactMap[c._id.toString()] = c; });
        const contactIds = matchingContacts.map(c => c._id);

        // 2. Find chats matching by phone number or contact name/nickname
        const namePhoneFilter = {
            ...accessFilter,
            $or: [
                { phoneNumber: { $regex: phoneQ, $options: 'i' } },
                { waId: { $regex: phoneQ, $options: 'i' } },
                { bsuid: { $regex: safeQ, $options: 'i' } },
                ...(contactIds.length > 0 ? [{ contactId: { $in: contactIds } }] : [])
            ]
        };

        const namePhoneChats = await Chat.find(namePhoneFilter)
            .sort({ lastMessageAt: -1 })
            .limit(parsedLimit)
            .populate('contactId', 'name nameOnWhatsApp nickname username profilePicture')
            .populate('assignedTo', 'name phone')
            .populate('wabaId', 'businessName phoneNumbers')
            .populate('tags', 'name color')
            .lean();

        // Tag each result with what matched
        const seenChatIds = new Set();
        const results = [];
        for (const chat of namePhoneChats) {
            const cid = chat._id.toString();
            seenChatIds.add(cid);
            let matchSource = 'phone';
            if (chat.contactId) {
                const n = chat.contactId.nickname || '';
                const nm = chat.contactId.name || '';
                if (n && n.match(new RegExp(safeQ, 'i'))) matchSource = 'nickname';
                else if (nm && nm.match(new RegExp(safeQ, 'i'))) matchSource = 'name';
            }
            results.push({ ...chat, matchSource });
        }

        // 3. Search messages for text content matches
        const remaining = parsedLimit - results.length;
        if (remaining > 0) {
            // Find messages whose text matches the query
            const msgFilter = { text: { $regex: safeQ, $options: 'i' }, type: { $ne: 'system' } };
            const matchingMessages = await Message.aggregate([
                { $match: msgFilter },
                { $sort: { createdAt: -1 } },
                { $group: {
                    _id: '$chatId',
                    matchedText: { $first: '$text' },
                    matchedAt: { $first: '$createdAt' },
                    matchedMessageId: { $first: '$_id' }
                }},
                { $limit: remaining + seenChatIds.size } // fetch extra to account for duplicates
            ]);

            // Filter out chats already found by name/phone
            const msgChatIds = matchingMessages
                .filter(m => !seenChatIds.has(m._id.toString()))
                .slice(0, remaining);

            if (msgChatIds.length > 0) {
                const msgChatFilter = {
                    ...accessFilter,
                    _id: { $in: msgChatIds.map(m => m._id) }
                };
                const msgChats = await Chat.find(msgChatFilter)
                    .populate('contactId', 'name nameOnWhatsApp nickname username profilePicture')
                    .populate('assignedTo', 'name phone')
                    .populate('wabaId', 'businessName phoneNumbers')
                    .populate('tags', 'name color')
                    .lean();

                // Build a lookup for matched messages
                const msgLookup = {};
                msgChatIds.forEach(m => {
                    msgLookup[m._id.toString()] = {
                        text: m.matchedText,
                        messageId: m.matchedMessageId
                    };
                });

                for (const chat of msgChats) {
                    const lookup = msgLookup[chat._id.toString()] || {};
                    results.push({
                        ...chat,
                        matchSource: 'message',
                        matchedMessage: lookup.text || '',
                        matchedMessageId: lookup.messageId || null
                    });
                }
            }
        }

        // Sort combined results by lastMessageAt descending
        results.sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0));

        res.json({ data: results, total: results.length, page: parseInt(page, 10), limit: parsedLimit });
    } catch (e) {
        next(e);
    }
}

async function get(req, res, next) {
    try {
        const chat = await Chat.findById(req.params.id)
            .populate('contactId', 'name nameOnWhatsApp nickname username bsuid profilePicture isOptedOut isBlocked remoteBlock customFields')
            .populate('assignedTo', 'name phone')
            .populate('wabaId', 'businessName phoneNumbers')
            .populate('collaborators', 'name phone')
            .populate('tags', 'name color');
        if (!chat) return res.status(404).json({ success: false, message: 'Chat not found' });
        res.json(chat);
    } catch (e) {
        next(e);
    }
}

async function assign(req, res, next) {
    try {
        const { staffId, userId } = req.body;
        const assigneeId = staffId || userId;
        const chat = await Chat.findById(req.params.id);
        if (!chat) return res.status(404).json({ success: false, message: 'Chat not found' });

        const { isMonthly } = require('../utils/tag');
        if (await isMonthly({ chat }) && req.user.role !== 'superadmin') {
            return res.status(403).json({ success: false, message: 'Only superadmins can assign or transfer monthly chats.' });
        }

        chat.assignedTo = assigneeId || null;
        await chat.save();

        await ChatActivity.create({
            chatId: chat._id,
            type: assigneeId ? 'assigned' : 'unassigned',
            performedBy: req.user._id,
            details: { assignedTo: assigneeId || undefined },
        });

        // Re-fetch with full population so the response matches GET /chats/:id
        const populated = await Chat.findById(chat._id)
            .populate('contactId', 'name nameOnWhatsApp nickname username bsuid profilePicture isOptedOut isBlocked remoteBlock customFields')
            .populate('assignedTo', 'name phone')
            .populate('wabaId', 'businessName phoneNumbers')
            .populate('collaborators', 'name phone')
            .populate('tags', 'name color');

        // Save a persistent system message so it appears after page refresh
        const systemText = assigneeId
            ? `${req.user.name || 'Admin'} assigned this chat to ${populated.assignedTo?.name || 'someone'}`
            : `${req.user.name || 'Admin'} unassigned this chat`;

        const sysMessage = await Message.create({
            chatId: chat._id,
            wabaId: chat.wabaId,
            direction: 'internal',
            type: 'system',
            text: systemText,
            sentBy: req.user._id,
        });
        const populatedSysMsg = await sysMessage.populate('sentBy', 'name phone');

        // Broadcast real-time update to all connected clients
        const io = getIO();
        const payload = { chatId: chat._id.toString(), chat: populated, systemMessage: populatedSysMsg };
        io.emit('chat:assigned', payload);   // everyone updates their chat list
        io.emit('chat:update', payload);     // also triggers chats list refresh

        // Notify the specific assigned staff member's personal room
        if (assigneeId) {
            io.to(`user:${assigneeId}`).emit('chat:assigned:me', {
                chatId: chat._id.toString(),
                chat: populated,
                assignedByName: req.user.name || 'Admin',
            });

            // Persistent notification + web push so the assignee is notified even when offline.
            // Don't notify the actor if they assigned the chat to themselves.
            if (String(assigneeId) !== String(req.user._id)) {
                try {
                    const notificationService = require('../services/notification.service');
                    const customerName = populated.contactId?.name
                        || populated.contactId?.nameOnWhatsApp
                        || populated.contactId?.nickname
                        || chat.phoneNumber
                        || 'a customer';
                    await notificationService.createNotification({
                        recipientId: assigneeId,
                        type: 'assignment',
                        title: 'Chat assigned to you',
                        body: `${req.user.name || 'Admin'} assigned the chat with ${customerName} to you`,
                        metadata: { chatId: chat._id.toString() },
                    });
                } catch (notifErr) {
                    console.error('Failed to create assignment notification:', notifErr);
                }
            }
        }

        // Trigger bot on agent assign
        if (assigneeId) {
            try {
                const botService = require('../services/bot.service');
                const Waba = require('../models/Waba');
                const waba = await Waba.findById(chat.wabaId);
                if (waba) {
                    botService.processAgentAssign({
                        waba,
                        phoneNumberId: chat.phoneNumberId || waba.phoneNumbers?.[0]?.phoneNumberId,
                        chat: populated,
                        agentId: assigneeId
                    }).catch(err => console.error('Error in bot processAgentAssign:', err));
                }
            } catch (botErr) {
                console.error('Failed to trigger agent assign bot flow:', botErr);
            }
        }

        res.json(populated);
    } catch (e) {
        next(e);
    }
}

async function transfer(req, res, next) {
    try {
        const { toUserId } = req.body;
        if (!toUserId) return res.status(400).json({ success: false, message: 'toUserId is required' });

        const chat = await Chat.findById(req.params.id);
        if (!chat) return res.status(404).json({ success: false, message: 'Chat not found' });

        const { isMonthly } = require('../utils/tag');
        if (await isMonthly({ chat }) && req.user.role !== 'superadmin') {
            return res.status(403).json({ success: false, message: 'Only superadmins can assign or transfer monthly chats.' });
        }

        const fromUserId = chat.assignedTo;
        chat.assignedTo = toUserId;
        await chat.save();

        await ChatActivity.create({
            chatId: chat._id,
            type: 'transferred',
            performedBy: req.user._id,
            details: { transferredFrom: fromUserId, transferredTo: toUserId },
        });

        // Re-fetch with full population so the response matches GET /chats/:id
        const populated = await Chat.findById(chat._id)
            .populate('contactId', 'name nameOnWhatsApp nickname username bsuid profilePicture isOptedOut isBlocked remoteBlock customFields')
            .populate('assignedTo', 'name phone')
            .populate('wabaId', 'businessName phoneNumbers')
            .populate('collaborators', 'name phone')
            .populate('tags', 'name color');

        // Resolve staff names for system message
        const { User } = require('../models');
        const toUser = await User.findById(toUserId, 'name');
        const toName = toUser?.name || populated.assignedTo?.name || 'someone';
        const fromName = req.user.name || 'Admin';

        // Create a system message so it appears in the chat history
        const sysMessage = await Message.create({
            chatId: chat._id,
            wabaId: chat.wabaId,
            direction: 'internal',
            type: 'system',
            text: `${fromName} assigned this chat to ${toName}`,
            sentBy: req.user._id,
        });
        const populatedSysMsg = await sysMessage.populate('sentBy', 'name phone');

        // Broadcast real-time update to all connected clients
        const io = getIO();
        io.emit('message:new', {
            chatId: chat._id.toString(),
            message: populatedSysMsg,
        });
        io.emit('chat:assigned', { chatId: chat._id.toString(), chat: populated, systemMessage: populatedSysMsg });
        io.emit('chat:update', { chatId: chat._id.toString(), chat: populated });

        // Notify the new assignee's personal room
        io.to(`user:${toUserId}`).emit('chat:assigned:me', {
            chatId: chat._id.toString(),
            chat: populated,
            assignedByName: fromName,
        });

        // Persistent notification + web push so the new assignee is notified even when offline.
        // Don't notify the actor if they transferred the chat to themselves.
        if (String(toUserId) !== String(req.user._id)) {
            try {
                const notificationService = require('../services/notification.service');
                const customerName = populated.contactId?.name
                    || populated.contactId?.nameOnWhatsApp
                    || populated.contactId?.nickname
                    || chat.phoneNumber
                    || 'a customer';
                await notificationService.createNotification({
                    recipientId: toUserId,
                    type: 'assignment',
                    title: 'Chat transferred to you',
                    body: `${fromName} transferred the chat with ${customerName} to you`,
                    metadata: { chatId: chat._id.toString() },
                });
            } catch (notifErr) {
                console.error('Failed to create transfer notification:', notifErr);
            }
        }

        // Trigger bot on agent assign
        try {
            const botService = require('../services/bot.service');
            const Waba = require('../models/Waba');
            const waba = await Waba.findById(chat.wabaId);
            if (waba) {
                botService.processAgentAssign({
                    waba,
                    phoneNumberId: chat.phoneNumberId || waba.phoneNumbers?.[0]?.phoneNumberId,
                    chat: populated,
                    agentId: toUserId
                }).catch(err => console.error('Error in bot processAgentAssign:', err));
            }
        } catch (botErr) {
            console.error('Failed to trigger agent assign bot flow on transfer:', botErr);
        }

        res.json(populated);
    } catch (e) {
        next(e);
    }
}

async function close(req, res, next) {
    try {
        const chat = await Chat.findById(req.params.id);
        if (!chat) return res.status(404).json({ success: false, message: 'Chat not found' });

        const now = new Date();
        chat.status = 'closed';
        chat.closedAt = now;
        await chat.save();

        await ChatActivity.create({
            chatId: chat._id,
            type: 'closed',
            performedBy: req.user._id,
            details: {},
        });

        const sysMessage = await Message.create({
            chatId: chat._id,
            wabaId: chat.wabaId,
            direction: 'internal',
            type: 'system',
            text: `${req.user.name || 'Admin'} closed this chat`,
            sentBy: req.user._id,
        });
        const populatedSysMsg = await sysMessage.populate('sentBy', 'name phone');

        // Re-fetch with full population so the frontend keeps contact info, assignment, and tags
        const populated = await Chat.findById(chat._id)
            .populate('contactId', 'name nameOnWhatsApp nickname username bsuid profilePicture isOptedOut isBlocked remoteBlock customFields')
            .populate('assignedTo', 'name phone')
            .populate('wabaId', 'businessName phoneNumbers')
            .populate('collaborators', 'name phone')
            .populate('tags', 'name color');

        const io = getIO();
        io.emit('message:new', {
            chatId: chat._id.toString(),
            message: populatedSysMsg
        });
        io.emit('chat:update', { chatId: chat._id.toString(), chat: populated });

        // Trigger bot on close conversation
        try {
            const botService = require('../services/bot.service');
            const Waba = require('../models/Waba');
            const waba = await Waba.findById(chat.wabaId);
            if (waba) {
                botService.processCloseConversation({
                    waba,
                    phoneNumberId: chat.phoneNumberId || waba.phoneNumbers?.[0]?.phoneNumberId,
                    chat: populated
                }).catch(err => console.error('Error in bot processCloseConversation:', err));
            }
        } catch (botErr) {
            console.error('Failed to trigger close conversation bot flow:', botErr);
        }

        res.json(populated);
    } catch (e) {
        next(e);
    }
}

async function reopen(req, res, next) {
    try {
        const chat = await Chat.findById(req.params.id);
        if (!chat) return res.status(404).json({ success: false, message: 'Chat not found' });

        // Only allow reopen if the WhatsApp 24-hour session window is still active.
        // Superadmins can bypass this restriction.
        const isSuperAdmin = req.user.role === 'superadmin';
        const sessionActive = chat.sessionExpiresAt && new Date(chat.sessionExpiresAt) > new Date();
        if (!isSuperAdmin && !sessionActive) {
            return res.status(400).json({
                success: false,
                message: 'Cannot reopen: the WhatsApp 24-hour session window has expired. Wait for the customer to message again.',
            });
        }

        chat.status = 'open';
        chat.closedAt = undefined;
        await chat.save();

        await ChatActivity.create({
            chatId: chat._id,
            type: 'reopened',
            performedBy: req.user._id,
            details: {},
        });

        const sysMessage = await Message.create({
            chatId: chat._id,
            wabaId: chat.wabaId,
            direction: 'internal',
            type: 'system',
            text: `${req.user.name || 'Admin'} reopened this chat`,
            sentBy: req.user._id,
        });
        const populatedSysMsg = await sysMessage.populate('sentBy', 'name phone');

        // Re-fetch with full population so the frontend keeps contact info, assignment, and tags
        const populated = await Chat.findById(chat._id)
            .populate('contactId', 'name nameOnWhatsApp nickname username bsuid profilePicture isOptedOut isBlocked remoteBlock customFields')
            .populate('assignedTo', 'name phone')
            .populate('wabaId', 'businessName phoneNumbers')
            .populate('collaborators', 'name phone')
            .populate('tags', 'name color');

        const io = getIO();
        io.emit('message:new', {
            chatId: chat._id.toString(),
            message: populatedSysMsg
        });
        io.emit('chat:update', { chatId: chat._id.toString(), chat: populated });

        res.json(populated);
    } catch (e) {
        next(e);
    }
}

async function markRead(req, res, next) {
    try {
        const chat = await Chat.findByIdAndUpdate(
            req.params.id,
            { isUnread: false, isManuallyUnread: false },
            { returnDocument: 'after' }
        );
        if (!chat) return res.status(404).json({ success: false, message: 'Chat not found' });
        res.json({ success: true });
    } catch (e) {
        next(e);
    }
}

async function markUnread(req, res, next) {
    try {
        const chat = await Chat.findByIdAndUpdate(
            req.params.id,
            { isUnread: true, isManuallyUnread: true },
            { returnDocument: 'after' }
        );
        if (!chat) return res.status(404).json({ success: false, message: 'Chat not found' });
        res.json({ success: true });
    } catch (e) {
        next(e);
    }
}

async function getMessages(req, res, next) {
    try {
        const { page = 1, limit = 50, messageId } = req.query;
        const filter = { chatId: req.params.id };

        let finalLimit = parseInt(limit, 10);
        let finalSkip = (parseInt(page, 10) - 1) * finalLimit;

        if (messageId) {
            const targetMsg = mongoose.isValidObjectId(messageId)
                ? await Message.findOne({ $or: [{ _id: messageId }, { messageId }] })
                : await Message.findOne({ messageId });
            if (targetMsg) {
                const newerCount = await Message.countDocuments({
                    chatId: req.params.id,
                    createdAt: { $gt: targetMsg.createdAt }
                });
                finalLimit = Math.max(finalLimit, newerCount + 50);
                finalSkip = 0;
            }
        }

        const [messages, total] = await Promise.all([
            Message.find(filter)
                .sort({ createdAt: -1 })
                .skip(finalSkip)
                .limit(finalLimit)
                .populate('sentBy', 'name phone')
                .populate({
                    path: 'replyToMessageId',
                    select: '_id text type mediaUrl caption waId sentBy',
                    populate: {
                        path: 'sentBy',
                        select: 'name'
                    }
                }),
            Message.countDocuments(filter),
        ]);
        
        // DEBUG: Log messages with quoted content
        const messagesWithQuoted = messages.filter(m => m.quotedMessage);
        if (messagesWithQuoted.length > 0) {
            logger.info(`[DEBUG] getMessages returning ${messagesWithQuoted.length} messages with quotedMessage:`, {
                messagesWithQuoted: messagesWithQuoted.map(m => ({
                    _id: m._id,
                    type: m.type,
                    quotedMessage: m.quotedMessage,
                    replyToMessageId: m.replyToMessageId
                }))
            });
        }
        
        res.json({ data: messages.reverse(), total, page: parseInt(page, 10), limit: finalLimit });
    } catch (e) {
        next(e);
    }
}

async function getActivities(req, res, next) {
    try {
        const { page = 1, limit = 30 } = req.query;
        const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);
        const filter = { chatId: req.params.id };
        const [activities, total] = await Promise.all([
            ChatActivity.find(filter)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(parseInt(limit, 10))
                .populate('performedBy', 'name phone'),
            ChatActivity.countDocuments(filter),
        ]);
        res.json({ data: activities, total, page: parseInt(page, 10), limit: parseInt(limit, 10) });
    } catch (e) {
        next(e);
    }
}

async function stats(req, res, next) {
    try {
        const { wabaId, assignedTo, tag, tags, tagId } = req.query;
        const filter = {};
        if (wabaId) filter.wabaId = wabaId;
        const filterTag = tag || tags || tagId;
        if (filterTag) filter.tags = filterTag;

        // Apply staff restriction or explicit filter
        if (req.user.role === 'staff') {
            filter.assignedTo = req.user._id;
        } else if (assignedTo) {
            filter.assignedTo = assignedTo === 'null' ? null : assignedTo;
        }

        const results = await Promise.all([
            Chat.countDocuments(filter),
            Chat.countDocuments({ ...filter, status: 'open' }),
            Chat.countDocuments({ ...filter, isUnread: true }),
            Chat.countDocuments({ ...filter, status: 'closed' }),
            Chat.countDocuments({
                ...filter,
                $or: [
                    { lastStaffMessageAt: null },
                    { $expr: { $gt: ['$lastCustomerMessageAt', '$lastStaffMessageAt'] } }
                ],
                status: { $ne: 'closed' }
            })
        ]);

        res.json({
            all: results[0],
            open: results[1],
            unread: results[2],
            closed: results[3],
            waiting: results[4]
        });
    } catch (e) {
        next(e);
    }
}

async function toggleDnd(req, res, next) {
    try {
        const { isDnd } = req.body;
        const chat = await Chat.findByIdAndUpdate(
            req.params.id,
            { isDnd: !!isDnd },
            { returnDocument: 'after' }
        );
        if (!chat) return res.status(404).json({ success: false, message: 'Chat not found' });
        res.json(chat);
    } catch (e) {
        next(e);
    }
}

async function getAutoMessages(req, res, next) {
    try {
        const chatId = req.params.id;
        const { page = 1, limit = 50 } = req.query;
        const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);

        // 1. Fetch all bot-sent messages for this chat
        const [autoMessages, total] = await Promise.all([
            Message.find({ chatId, sentByBot: true })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(parseInt(limit, 10))
                .lean(),
            Message.countDocuments({ chatId, sentByBot: true }),
        ]);

        // 2. Fetch ProductReplyLogs for this chat to enrich product code replies
        const productLogs = await ProductReplyLog.find({ chatId })
            .populate('productId', 'code name category weight')
            .lean();

        // Build lookup: messageId (ObjectId) -> productLog
        const productLogByMsgId = {};
        for (const log of productLogs) {
            if (log.messageId) {
                productLogByMsgId[log.messageId.toString()] = log;
            }
        }

        // 3. Fetch BotExecution logs for this chat to identify which flow triggered which message
        const botExecutions = await BotExecution.find({ chatId })
            .populate('flowId', 'name')
            .sort({ startedAt: -1 })
            .lean();

        // 4. Enrich each auto message with source context
        const enriched = autoMessages.map(msg => {
            const result = {
                _id: msg._id,
                messageId: msg.messageId,
                type: msg.type,
                text: msg.text,
                mediaUrl: msg.mediaUrl,
                caption: msg.caption,
                status: msg.status,
                createdAt: msg.createdAt,
                direction: msg.direction,
                metadata: msg.metadata,
                // Determine source/medium
                source: 'bot',
                sourceLabel: 'Bot Flow',
                sourceIcon: 'bot',
                productCode: null,
                productInfo: null,
                flowName: null,
            };

            // Check if this is a product code auto-reply
            if (msg.metadata?.autoReplyType === 'product_lookup') {
                const source = msg.metadata?.source;
                if (source === 'image_ocr') {
                    result.source = 'image_ocr';
                    result.sourceLabel = 'Image Code Detection';
                    result.sourceIcon = 'image';
                } else {
                    result.source = 'text_code';
                    result.sourceLabel = 'Chat Code Detection';
                    result.sourceIcon = 'text';
                }
                result.productCode = msg.metadata?.matchedCode || null;

                // Enrich with product log data
                const pLog = productLogByMsgId[msg.replyToMessageId?.toString()];
                if (pLog?.productId) {
                    // If product is silver, remove weight before sending to clients
                    try {
                        const prod = { ...pLog.productId };
                        if (prod.category && prod.category.toString().toLowerCase() === 'silver') {
                            delete prod.weight;
                        }
                        result.productInfo = prod;
                    } catch (e) {
                        result.productInfo = pLog.productId;
                    }
                }
            } else {
                // This is a bot flow message - find which flow triggered it
                const msgTime = new Date(msg.createdAt).getTime();
                const matchingExec = botExecutions.find(exec => {
                    const startTime = new Date(exec.startedAt).getTime();
                    const endTime = exec.completedAt ? new Date(exec.completedAt).getTime() : startTime + 60000;
                    return msgTime >= startTime && msgTime <= endTime + 5000;
                });
                if (matchingExec?.flowId) {
                    result.flowName = matchingExec.flowId.name || 'Unknown Flow';
                }
            }

            return result;
        });

        res.json({ data: enriched, total, page: parseInt(page, 10), limit: parseInt(limit, 10) });
    } catch (e) {
    }
}

async function getBotExecutionLogs(req, res, next) {
    try {
        const chatId = req.params.id;
        const { limit = 20 } = req.query;

        // Fetch bot execution logs for this chat
        const executions = await require('../models/BotExecution').find({ chatId })
            .populate('flowId', 'name')
            .sort({ startedAt: -1 })
            .limit(parseInt(limit, 10))
            .lean();

        if (!executions || executions.length === 0) {
            return res.json({ executions: [], total: 0 });
        }

        // Calculate execution duration and enrich data
        const enriched = executions.map(exec => ({
            ...exec,
            duration: exec.completedAt ? new Date(exec.completedAt).getTime() - new Date(exec.startedAt).getTime() : null,
            flowName: exec.flowId?.name || 'Unknown Flow',
            stepCount: (exec.executionLog || []).length,
        }));

        res.json({ 
            executions: enriched,
            total: await require('../models/BotExecution').countDocuments({ chatId })
        });
    } catch (e) {
        next(e);
    }
}

async function getAllAutoMessages(req, res, next) {
    try {
        const { page = 1, limit = 50 } = req.query;
        const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);

        // 1. Fetch all bot-sent messages system-wide
        const [autoMessages, total] = await Promise.all([
            Message.find({ sentByBot: true })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(parseInt(limit, 10))
                .populate({
                    path: 'chatId',
                    select: 'phoneNumber',
                    populate: {
                       path: 'contactId',
                       select: 'name phone'
                    }
                })
                .lean(),
            Message.countDocuments({ sentByBot: true }),
        ]);

        // 2. Fetch all related ProductReplyLogs to enrich product code replies
        const chatIds = [...new Set(autoMessages.map(m => m.chatId?._id?.toString()).filter(Boolean))];
        const productLogs = await ProductReplyLog.find({ chatId: { $in: chatIds } })
            .populate('productId', 'code name category weight')
            .lean();

        // Build lookup: messageId (ObjectId) -> productLog
        const productLogByMsgId = {};
        for (const log of productLogs) {
            if (log.messageId) {
                productLogByMsgId[log.messageId.toString()] = log;
            }
        }

        // 3. Fetch BotExecution logs for these chats
        const botExecutions = await BotExecution.find({ chatId: { $in: chatIds } })
            .populate('flowId', 'name')
            .sort({ startedAt: -1 })
            .lean();

        // 4. Enrich each auto message with source context
        const enriched = autoMessages.map(msg => {
            const result = {
                _id: msg._id,
                messageId: msg.messageId,
                chat: msg.chatId, // Includes populated chat data (contact, phone)
                type: msg.type,
                text: msg.text,
                mediaUrl: msg.mediaUrl,
                caption: msg.caption,
                status: msg.status,
                createdAt: msg.createdAt,
                direction: msg.direction,
                metadata: msg.metadata,
                source: 'bot',
                sourceLabel: 'Bot Flow',
                sourceIcon: 'bot',
                productCode: null,
                productInfo: null,
                flowName: null,
            };

            if (msg.metadata?.autoReplyType === 'product_lookup') {
                const source = msg.metadata?.source;
                if (source === 'image_ocr') {
                    result.source = 'image_ocr';
                    result.sourceLabel = 'Image Code Detection';
                    result.sourceIcon = 'image';
                } else {
                    result.source = 'text_code';
                    result.sourceLabel = 'Chat Code Detection';
                    result.sourceIcon = 'text';
                }
                result.productCode = msg.metadata?.matchedCode || null;

                const pLog = productLogByMsgId[msg.replyToMessageId?.toString()];
                if (pLog?.productId) {
                    // If product is silver, remove weight before sending to clients
                    try {
                        const prod = { ...pLog.productId };
                        if (prod.category && prod.category.toString().toLowerCase() === 'silver') {
                            delete prod.weight;
                        }
                        result.productInfo = prod;
                    } catch (e) {
                        result.productInfo = pLog.productId;
                    }
                }
            } else {
                const msgTime = new Date(msg.createdAt).getTime();
                const chatIdStr = msg.chatId?._id?.toString();
                const matchingExec = botExecutions.find(exec => {
                    if (exec.chatId?.toString() !== chatIdStr) return false;
                    const startTime = new Date(exec.startedAt).getTime();
                    const endTime = exec.completedAt ? new Date(exec.completedAt).getTime() : startTime + 60000;
                    return msgTime >= startTime && msgTime <= endTime + 5000;
                });
                if (matchingExec?.flowId) {
                    result.flowName = matchingExec.flowId.name || 'Unknown Flow';
                }
            }

            return result;
        });

        res.json({ data: enriched, total, page: parseInt(page, 10), limit: parseInt(limit, 10) });
    } catch (e) {
        next(e);
    }
}

async function deleteAllAutoMessages(req, res, next) {
    try {
        const result = await Message.deleteMany({ sentByBot: true });
        res.json({ 
            success: true, 
            message: `Deleted ${result.deletedCount} automated message logs`,
            deletedCount: result.deletedCount 
        });
    } catch (e) {
        next(e);
    }
}

async function startWithPhone(req, res, next) {
    try {
        const { phoneNumber, wabaId } = req.body;
        
        if (!phoneNumber) {
            return res.status(400).json({ success: false, message: 'Phone number is required' });
        }

        // Normalize phone number (remove any non-digits except leading +)
        // Full international number: "9874085669" -> "919874085669" (see utils/waIdentity)
        const normalizedPhone = require('../utils/waIdentity').normalizePhone(phoneNumber);
        if (!normalizedPhone || normalizedPhone.length < 10) {
            return res.status(400).json({ success: false, message: 'Invalid phone number format' });
        }

        // Use provided wabaId or get the first active WABA
        let selectedWabaId = wabaId;
        let selectedPhoneNumberId = null;

        if (!selectedWabaId) {
            const Waba = require('../models/Waba');
            const waba = await Waba.findOne({ isActive: true }).lean();
            if (!waba) {
                return res.status(400).json({ success: false, message: 'No active WABA found' });
            }
            selectedWabaId = waba._id.toString();
            
            // Get the first or default phone number from the WABA
            if (waba.phoneNumbers && waba.phoneNumbers.length > 0) {
                const defaultPhone = waba.phoneNumbers.find(p => p.isDefault) || waba.phoneNumbers[0];
                selectedPhoneNumberId = defaultPhone.phoneNumberId;
            }
        } else {
            // Get phone number ID for the specified WABA
            const Waba = require('../models/Waba');
            const waba = await Waba.findById(selectedWabaId).lean();
            if (!waba) {
                return res.status(400).json({ success: false, message: 'WABA not found' });
            }
            if (waba.phoneNumbers && waba.phoneNumbers.length > 0) {
                const defaultPhone = waba.phoneNumbers.find(p => p.isDefault) || waba.phoneNumbers[0];
                selectedPhoneNumberId = defaultPhone.phoneNumberId;
            }
        }

        if (!selectedPhoneNumberId) {
            return res.status(400).json({ success: false, message: 'No phone number found for WABA' });
        }

        // Find or create contact
        const Contact = require('../models/Contact');
        let contact = await Contact.findOne({ phoneNumber: normalizedPhone }).lean();
        
        if (!contact) {
            contact = await Contact.create({
                phoneNumber: normalizedPhone,
                waId: normalizedPhone, // WhatsApp ID is typically the phone number
                createdAt: new Date(),
                updatedAt: new Date()
            });
        }

        // Find or create chat
        let chat = await Chat.findOne({
            wabaId: selectedWabaId,
            phoneNumber: normalizedPhone
        }).populate('contactId', 'name nameOnWhatsApp nickname username bsuid profilePicture isOptedOut isBlocked remoteBlock')
          .populate('wabaId', 'businessName phoneNumbers')
          .populate('assignedTo', 'name phone')
          .populate('tags', 'name color');

        if (!chat) {
            chat = await Chat.create({
                wabaId: selectedWabaId,
                phoneNumberId: selectedPhoneNumberId,
                contactId: contact._id,
                phoneNumber: normalizedPhone,
                waId: normalizedPhone,
                status: 'open',
                isUnread: false,
                createdAt: new Date(),
                updatedAt: new Date()
            });

            // Populate the newly created chat
            chat = await Chat.findById(chat._id)
                .populate('contactId', 'name nameOnWhatsApp nickname username bsuid profilePicture isOptedOut isBlocked remoteBlock')
                .populate('wabaId', 'businessName phoneNumbers')
                .populate('assignedTo', 'name phone')
                .populate('tags', 'name color');

            // Emit socket event for real-time update
            const io = getIO();
            io.emit('chat:new', { chat });
        }

        res.json({ success: true, chat, chatId: chat._id.toString() });
    } catch (e) {
        next(e);
    }
}

module.exports = {
    bulkAssignRandom,
    list,
    search,
    get,
    assign,
    transfer,
    close,
    reopen,
    markRead,
    markUnread,
    getMessages,
    getActivities,
    getAutoMessages,
    getAllAutoMessages,
    deleteAllAutoMessages,
    getBotExecutionLogs,
    stats,
    toggleDnd,
    startWithPhone,
};

/**
 * POST /chats/bulk-assign-random   (admin / superadmin only — enforced in the service as well)
 * Body: { wabaId?, status?, tagId?, isUnread?, isWaiting?, dryRun?, confirm?, expectedCount?, requestId? }
 * The chat set is re-evaluated on the server (the browser never sends chat ids).
 */
async function bulkAssignRandom(req, res, next) {
    try {
        const { bulkAssignRandom: run, BulkAssignError } = require('../services/bulkAssign.service');
        const { User } = require('../models');
        const { getMonthlyTagId } = require('../utils/tag');
        const mongoose = require('mongoose');
        const { wabaId, status, tagId, isUnread, isWaiting, dryRun, confirm, expectedCount, requestId } = req.body || {};

        const isId = (v) => typeof v === 'string' && mongoose.isValidObjectId(v);
        const filter = {};
        if (wabaId !== undefined && wabaId !== '') {
            if (!isId(wabaId)) return res.status(400).json({ success: false, message: 'Invalid wabaId' });
            filter.wabaId = wabaId;
        }
        if (status !== undefined && status !== '') {
            if (!['open', 'closed', 'awaiting_reply'].includes(status)) return res.status(400).json({ success: false, message: 'Invalid status' });
            filter.status = status;
        }
        if (tagId !== undefined && tagId !== '') {
            if (!isId(tagId)) return res.status(400).json({ success: false, message: 'Invalid tagId' });
            filter.tags = tagId;
        }
        if (isUnread !== undefined) filter.isUnread = isUnread === true || isUnread === 'true';
        if (isWaiting === true || isWaiting === 'true') {
            filter.$or = [
                { lastStaffMessageAt: null },
                { $expr: { $gt: ['$lastCustomerMessageAt', '$lastStaffMessageAt'] } },
            ];
            if (!filter.status) filter.status = { $ne: 'closed' };
        }

        const isDry = dryRun === true || dryRun === 'true';
        if (!isDry && confirm !== true) {
            return res.status(400).json({ success: false, code: 'CONFIRMATION_REQUIRED', message: 'Explicit confirmation is required.' });
        }
        const expected = expectedCount === undefined ? undefined : Number(expectedCount);
        if (expected !== undefined && (!Number.isInteger(expected) || expected < 1)) {
            return res.status(400).json({ success: false, message: 'Invalid expectedCount' });
        }

        const result = await run(
            { Chat, User, ChatActivity, getMonthlyTagId, logger },
            { actor: req.user, filter, dryRun: isDry, expectedCount: expected, requestId: typeof requestId === 'string' ? requestId.slice(0, 80) : undefined }
        );

        if (!isDry && result.assigned > 0 && !result.duplicateRequest) {
            try {
                const io = getIO();
                io.emit('chats:bulk-assigned', { count: result.assigned });
                for (const s of result.perStaff) {
                    io.to(`user:${s.staffId}`).emit('chats:bulk-assigned:me', { count: s.count, assignedByName: req.user.name || 'Admin' });
                }
            } catch (e) {
                logger.warn('Socket emit failed for bulk assignment:', e.message);
            }
        }
        res.json({ success: true, ...result });
    } catch (e) {
        if (e && e.name === 'BulkAssignError') {
            return res.status(e.status).json({ success: false, code: e.code, message: e.message });
        }
        next(e);
    }
}
