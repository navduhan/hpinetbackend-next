const express = require("express");
const { asyncHandler } = require("../middleware/asyncHandler");
const {
  listAnnotation,
  listEffector,
  bundleAnnotation,
  getPlantSnapshot,
  rebuildPlantSnapshots
} = require("../services/annotationService");
const { getSequence, getSequencePair } = require("../services/sequenceService");

const router = express.Router();

router.get(
  "/go/",
  asyncHandler(async (req, res) => {
    const data = await listAnnotation({
      type: "go",
      species: req.query.species,
      sptype: req.query.sptype,
      page: req.query.page,
      size: req.query.size,
      q: req.query.q,
      gene: req.query.gene
    });
    res.json(data);
  })
);

router.get(
  "/kegg/",
  asyncHandler(async (req, res) => {
    const data = await listAnnotation({
      type: "kegg",
      species: req.query.species,
      sptype: req.query.sptype,
      page: req.query.page,
      size: req.query.size,
      q: req.query.q,
      gene: req.query.gene
    });
    res.json(data);
  })
);

router.get(
  "/interpro/",
  asyncHandler(async (req, res) => {
    const data = await listAnnotation({
      type: "interpro",
      species: req.query.species,
      sptype: req.query.sptype,
      page: req.query.page,
      size: req.query.size,
      q: req.query.q,
      gene: req.query.gene
    });
    res.json(data);
  })
);

router.get(
  "/local/",
  asyncHandler(async (req, res) => {
    const data = await listAnnotation({
      type: "local",
      species: req.query.species,
      sptype: req.query.sptype,
      page: req.query.page,
      size: req.query.size,
      q: req.query.q,
      gene: req.query.gene
    });
    res.json(data);
  })
);

router.get(
  "/tf/",
  asyncHandler(async (req, res) => {
    const data = await listAnnotation({
      type: "tf",
      species: req.query.species,
      sptype: req.query.sptype,
      page: req.query.page,
      size: req.query.size,
      q: req.query.q,
      gene: req.query.gene
    });
    res.json(data);
  })
);

router.get(
  "/effector/",
  asyncHandler(async (req, res) => {
    const data = await listEffector({
      species: req.query.species,
      page: req.query.page,
      size: req.query.size,
      q: req.query.q,
      gene: req.query.gene
    });
    res.json(data);
  })
);

router.get(
  "/annotation/",
  asyncHandler(async (req, res) => {
    const data = await bundleAnnotation({
      host: req.query.host,
      pathogen: req.query.pathogen,
      hid: req.query.hid,
      pid: req.query.pid
    });
    res.json(data);
  })
);

router.get(
  "/sequence/",
  asyncHandler(async (req, res) => {
    const data = await getSequence({
      species: req.query.species,
      gene: req.query.gene
    });
    res.json(data);
  })
);

router.get(
  "/sequence_pair/",
  asyncHandler(async (req, res) => {
    const data = await getSequencePair({
      host: req.query.host,
      hid: req.query.hid,
      pathogen: req.query.pathogen,
      pid: req.query.pid
    });
    res.json(data);
  })
);

router.get(
  "/plant_snapshot/",
  asyncHandler(async (req, res) => {
    const data = await getPlantSnapshot({
      host: req.query.host,
      pathogen: req.query.pathogen,
      allowLiveFallback: req.query.live !== "0"
    });
    res.json(data);
  })
);

router.post(
  "/plant_snapshot/rebuild/",
  asyncHandler(async (req, res) => {
    const data = await rebuildPlantSnapshots({
      host: req.body?.host,
      pathogen: req.body?.pathogen
    });
    res.json(data);
  })
);

module.exports = router;
