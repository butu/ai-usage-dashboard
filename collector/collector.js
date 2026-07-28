#!/usr/bin/env node
'use strict';

const collector = require('./bin/collector.js');

if (require.main === module)
    collector.run();

module.exports = collector;
