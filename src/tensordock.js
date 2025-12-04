// src/tensordock.js
const axios = require('axios');

const BASE_URL = process.env.TENSORDOCK_BASE_URL || 'https://api.tensordock.com';
const API_KEY = process.env.TENSORDOCK_API_KEY || '';

async function startInstance(instanceId) {
  // Simple mock mode when API key is not configured, so you can demo without real calls.
  if (!API_KEY) {
    console.log('[tensordock] mock start for instance', instanceId);
    return {
      data: {
        type: 'instance',
        id: instanceId,
        attributes: { status: 'starting' }
      }
    };
  }

  const res = await axios.post(
    `${BASE_URL}/api/v2/instances/${instanceId}/start`,
    {},
    {
      headers: {
        Authorization: `Bearer ${API_KEY}`
      }
    }
  );
  return res.data;
}

async function stopInstance(instanceId) {
  if (!API_KEY) {
    console.log('[tensordock] mock stop for instance', instanceId);
    return {
      data: {
        type: 'instance',
       id: instanceId,
        attributes: { status: 'stopping' }
      }
    };
  }

  const res = await axios.post(
    `${BASE_URL}/api/v2/instances/${instanceId}/stop`,
    {},
    {
      headers: {
        Authorization: `Bearer ${API_KEY}`
      }
    }
  );
  return res.data;
}

module.exports = {
  startInstance,
  stopInstance
};
